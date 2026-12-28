import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {MiniAppsBotsService} from '../domains/miniapps/service.js'
import {BotWebhookInspectorService} from '../domains/miniapps/webhook-inspector.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set([
    'VALIDATION_FAILED', 'NOT_FOUND', 'CONFLICT', 'FORBIDDEN', 'UNAUTHENTICATED', 'RATE_LIMITED',
    'CAPABILITY_DISABLED', 'INSTALL_NOT_ENTITLED', 'RELEASE_REVOKED', 'UNTRUSTED_RELEASE', 'CONVERSATION_ENCRYPTED',
  ])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

function mutationsDisabledError(): Error & {code: string} {
  return Object.assign(new Error('Mutations disabled'), {code: 'CAPABILITY_DISABLED'})
}

/**
 * P18 Mini Apps + Bots (design sections 3, 4, 5, 7).
 *
 * User routes (session auth):
 *   POST   /v1/bots                                  create a bot (token shown once)
 *   GET    /v1/bots/mine                             the account's bots
 *   GET    /v1/bots/:botId                           bot profile (native UI data)
 *   POST   /v1/bots/:botId/rotate-token              rotate the bot token (new token shown once)
 *   PATCH  /v1/bots/:botId                           owner update (webhook, linked apps, profile)
 *   POST   /v1/conversations/:conversationId/bots/:botId   add a bot to a conversation
 *   POST   /v1/bots/:botId/callbacks                 a user taps an inline-keyboard button
 *   GET    /v1/bots/:botId/webhook-deliveries        owner delivery inspector, redacted (find 155)
 *   POST   /v1/bots/:botId/webhook-deliveries/:eventId/redeliver  manual redelivery of a failed event
 *   GET    /v1/bot-messages/:messageId/keyboard      native keyboard data for a bot message
 *   POST   /v1/miniapps                              submit a Mini App (Forge-linked, manifest-validated)
 *   GET    /v1/miniapps                              the Apps catalogue (published only)
 *   GET    /v1/miniapps/:id                          one Mini App (registry metadata)
 *   POST   /v1/miniapps/:id/publish                  verify external signature against a registered ACTIVE key + publish (Forge draft must be approved)
 *   POST   /v1/miniapps/:id/revoke                   publisher revokes a version
 *   POST   /v1/miniapps/:id/suspend                  publisher suspends a version
 *   POST   /v1/miniapps/:id/install                  install (own install record, not Premium entitlements)
 *   DELETE /v1/miniapps/:id/install                  uninstall
 *   GET    /v1/me/miniapps                           my installed Mini Apps
 *   POST   /v1/miniapps/:id/launch                   launch verification for the native host
 *   POST   /v1/miniapps/:id/send-data                validated sendData to the owner bot
 *
 * Bot API (bot token auth, Authorization: Bearer mbot_...):
 *   GET    /v1/bot-api/updates                       long-poll updates (messages + events)
 *   POST   /v1/bot-api/send-message                  sendMessage (+ native inline keyboard)
 *   POST   /v1/bot-api/edit-message                  editMessage (own messages only)
 *   POST   /v1/bot-api/delete-message                deleteMessage (own messages only)
 *   POST   /v1/bot-api/set-commands                  setCommands
 *   GET    /v1/bot-api/commands                      getCommands
 *   POST   /v1/bot-api/answer-callback               answerCallback
 *   POST   /v1/bot-api/launch-mini-app               launchMiniApp (registry card into a chat)
 *   GET    /v1/bot-api/chat-member                   getChatMember (scoped)
 *   GET    /v1/bot-api/user                          getUser (scoped to shared conversations)
 *
 * No route here downloads or executes code: Mini Apps are signed package
 * records, bots are server-side actors, keyboards and cards are data.
 */
export async function registerMiniAppsRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>; mutationsAllowed: boolean},
): Promise<void> {
  void config
  const service = new MiniAppsBotsService(db)
  const inspector = new BotWebhookInspectorService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})

  const userWrite = async (request: any, reply: any, run: (auth: any) => Promise<unknown>, fallback: string, status = 200) => {
    if (!options.mutationsAllowed) return mapError(reply, mutationsDisabledError(), request.id, 'Mutations disabled')
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.code(status).send(successEnvelope(await run(auth), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, fallback)
    }
  }
  const userRead = async (request: any, reply: any, run: (auth: any) => Promise<unknown>, fallback: string) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return reply.send(successEnvelope(await run(auth), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, fallback)
    }
  }
  const botCall = async (request: any, reply: any, run: (bot: any) => Promise<unknown>, fallback: string, status = 200) => {
    const header = (request.headers?.authorization as string | undefined) ?? ''
    const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : ''
    try {
      const bot = await service.resolveBotToken(token)
      return reply.code(status).send(successEnvelope(await run(bot), request.id))
    } catch (error) {
      return mapError(reply, error, request.id, fallback)
    }
  }

  // ------------------------------------------------------------------ bots (user)
  app.post('/v1/bots', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.createBot(auth.accountId, request.body ?? {}), 'Unable to create the bot', 201))
  app.get('/v1/bots/mine', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listMyBots(auth.accountId), 'Unable to list your bots'))
  app.get('/v1/bots/:botId', read(), async (request: any, reply: any) =>
    userRead(request, reply, () => service.getBot(request.params.botId), 'Unable to load this bot'))
  app.post('/v1/bots/:botId/rotate-token', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.rotateBotToken(auth.accountId, request.params.botId), 'Unable to rotate the bot token'))
  app.patch('/v1/bots/:botId', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.updateBot(auth.accountId, request.params.botId, request.body ?? {}), 'Unable to update the bot'))
  app.post('/v1/conversations/:conversationId/bots/:botId', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.addBotToConversation(auth.accountId, [auth.actorId], request.params.botId, request.params.conversationId), 'Unable to add the bot'))
  app.post('/v1/bots/:botId/callbacks', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.recordCallback([auth.actorId], request.params.botId, request.body ?? {}), 'Unable to send that tap to the bot', 201))
  app.get('/v1/bots/:botId/webhook-deliveries', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => inspector.listDeliveries(auth.accountId, request.params.botId, request.query ?? {}), 'Unable to load webhook deliveries'))
  app.post('/v1/bots/:botId/webhook-deliveries/:eventId/redeliver', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => inspector.redeliver(auth.accountId, request.params.botId, request.params.eventId, request.body ?? {}), 'Unable to redeliver that event'))
  app.get('/v1/bot-messages/:messageId/keyboard', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.getKeyboardForMessage([auth.actorId], request.params.messageId), 'Unable to load that keyboard'))

  // -------------------------------------------------------------- mini apps (user)
  app.post('/v1/miniapps', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.submitMiniApp(auth.accountId, request.body ?? {}), 'Unable to submit the Mini App', 201))
  app.get('/v1/miniapps', read(), async (request: any, reply: any) =>
    userRead(request, reply, () => service.listCatalogue({category: request.query?.category, surface: request.query?.surface}), 'Unable to load the Apps catalogue'))
  app.get('/v1/miniapps/:id', read(), async (request: any, reply: any) =>
    userRead(request, reply, () => service.getMiniApp(request.params.id), 'Unable to load this Mini App'))
  app.post('/v1/miniapps/:id/publish', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.publishMiniApp(auth.accountId, request.params.id, (request.body ?? {}).version, request.body ?? {}), 'Unable to publish the Mini App'))
  app.post('/v1/miniapps/:id/revoke', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.setMiniAppStatus(auth.accountId, request.params.id, (request.body ?? {}).version, 'revoked'), 'Unable to revoke the Mini App'))
  app.post('/v1/miniapps/:id/suspend', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.setMiniAppStatus(auth.accountId, request.params.id, (request.body ?? {}).version, 'suspended'), 'Unable to suspend the Mini App'))
  app.post('/v1/miniapps/:id/install', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.installMiniApp(auth.accountId, request.params.id, (request.body ?? {}).version), 'Unable to install the Mini App', 201))
  app.delete('/v1/miniapps/:id/install', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.uninstallMiniApp(auth.accountId, request.params.id), 'Unable to uninstall the Mini App'))
  app.get('/v1/me/miniapps', read(), async (request: any, reply: any) =>
    userRead(request, reply, (auth) => service.listMyInstalls(auth.accountId), 'Unable to list your Mini Apps'))
  app.post('/v1/miniapps/:id/launch', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.launchCheck(auth.accountId, request.params.id, request.body ?? {}), 'Unable to verify this Mini App for launch'))
  app.post('/v1/miniapps/:id/send-data', write(), async (request: any, reply: any) =>
    userWrite(request, reply, (auth) => service.submitMiniAppData(auth.accountId, [auth.actorId], request.params.id, request.body ?? {}), 'Unable to send that data', 201))

  // ------------------------------------------------------------------ bot API
  app.get('/v1/bot-api/updates', read(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.getUpdates(bot, request.query?.offset ?? null), 'Unable to read updates'))
  app.post('/v1/bot-api/send-message', write(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.botSendMessage(bot, request.body ?? {}), 'Unable to send that message', 201))
  app.post('/v1/bot-api/edit-message', write(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.botEditMessage(bot, (request.body ?? {}).messageId, (request.body ?? {}).text), 'Unable to edit that message'))
  app.post('/v1/bot-api/delete-message', write(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.botDeleteMessage(bot, (request.body ?? {}).messageId), 'Unable to delete that message'))
  app.post('/v1/bot-api/set-commands', write(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.setCommands(bot, (request.body ?? {}).commands), 'Unable to set commands'))
  app.get('/v1/bot-api/commands', read(), async (request: any, reply: any) =>
    botCall(request, reply, async (bot) => ({botId: bot.bot_id, commands: bot.commands}), 'Unable to read commands'))
  app.post('/v1/bot-api/answer-callback', write(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.answerCallback(bot, (request.body ?? {}).eventId), 'Unable to answer that callback'))
  app.post('/v1/bot-api/launch-mini-app', write(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.launchMiniApp(bot, request.body ?? {}), 'Unable to launch that Mini App', 201))
  app.get('/v1/bot-api/chat-member', read(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.getChatMember(bot, request.query?.conversationId, request.query?.actorId), 'Unable to read that member'))
  app.get('/v1/bot-api/user', read(), async (request: any, reply: any) =>
    botCall(request, reply, (bot) => service.getUserForBot(bot, request.query?.actorId), 'Unable to read that user'))
}
