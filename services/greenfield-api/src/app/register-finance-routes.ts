import type {
  CreateFinanceEntryInput,
  CreateFinanceInvoiceInput,
  RecordFinancePaymentInput,
  UpdateFinanceEntryInput,
  UpdateFinanceInvoiceInput,
  UpdateFinanceSettingsInput,
} from '@modula/api-contracts'
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import {FinanceService, financeToday} from '../domains/finance/service.js'
import type {PaymentProvider} from '../domains/monetisation/providers/types.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import {decodeCursor, parseLimit} from '../transport/pagination.js'

type RateConfig = Record<string, unknown>

const idParams = (name: string) => ({type: 'object', additionalProperties: false, required: [name],
  properties: {[name]: {type: 'string', minLength: 1, maxLength: 80}}})
const str = (maxLength: number) => ({type: 'string', maxLength})
const nullableStr = (maxLength: number) => ({type: ['string', 'null'], maxLength})
const dateOnly = {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$'}
const nullableDate = {type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$'}
const currency = {type: 'string', pattern: '^[A-Z]{3}$'}
const todayQuery = {today: dateOnly}

const entryProperties = {
  kind: {type: 'string', enum: ['income', 'expense']},
  amountMinor: {type: 'integer', minimum: 1, maximum: 100_000_000},
  currency,
  occurredOn: dateOnly,
  title: {type: 'string', minLength: 1, maxLength: 120},
  counterparty: nullableStr(120),
  category: nullableStr(40),
  note: nullableStr(500),
  receiptAttachmentId: nullableStr(200),
}
const invoiceProperties = {
  currency,
  clientName: {type: 'string', minLength: 1, maxLength: 120},
  clientEmail: nullableStr(200),
  clientAddress: nullableStr(500),
  issueDate: nullableDate,
  dueDate: nullableDate,
  taxRateBps: {type: 'integer', minimum: 0, maximum: 10_000},
  discountMinor: {type: 'integer', minimum: 0},
  notes: nullableStr(1000),
  internalNote: nullableStr(500),
  lines: {type: 'array', maxItems: 50, items: {
    type: 'object', additionalProperties: false,
    required: ['description', 'quantityThousandths', 'unitPriceMinor'],
    properties: {
      description: {type: 'string', minLength: 1, maxLength: 300},
      quantityThousandths: {type: 'integer', minimum: 1, maximum: 1_000_000},
      unitPriceMinor: {type: 'integer', minimum: 0, maximum: 100_000_000},
    },
  }},
}
const expectedVersionBody = {type: 'object', additionalProperties: false, required: ['expectedVersion'],
  properties: {expectedVersion: {type: 'integer', minimum: 1}}}

function sendError(reply: FastifyReply, code: any, message: string, requestId: string, details?: Record<string, unknown>) {
  return reply.code(statusForError(code)).send(failureEnvelope(code, message, requestId, details ? {details} : undefined))
}

function mapError(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  const code = (error as {code?: string})?.code
  if (['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'UNAUTHENTICATED', 'CAPABILITY_DISABLED'].includes(code ?? '')) {
    const details = (error as {details?: Record<string, unknown>})?.details
    return sendError(reply, code, (error as Error).message || fallback, requestId, details)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

function rejectUnknownBody(allowed: readonly string[]) {
  const permitted = new Set(allowed)
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return
    const unknown = Object.keys(request.body as Record<string, unknown>).filter(key => !permitted.has(key))
    if (unknown.length > 0) return sendError(reply, 'VALIDATION_FAILED', `Unknown request field: ${unknown[0]}`, request.id)
  }
}

/**
 * Finance routes (migration 180). Account-scoped, `social:read`, and the
 * X-Acting-Actor header is deliberately never read: a company page can
 * never see or write personal finance. Every response is no-store (money
 * reads do not belong in a cache). There is no Finance feature flag —
 * bookkeeping works with no payment provider connected, and the creator
 * section reports monetisation's own flags honestly. Invoice sharing
 * Invoice sharing adds exactly one public route, token-gated and silent
 * in the logs so the token in its path is never written down.
 *
 * Registered after the monetisation provider is resolved so Finance and
 * monetisation always agree on whether a provider is configured. Finance
 * itself never calls the provider.
 */
export async function registerFinanceRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {profileConfig: RateConfig; writeConfig: RateConfig; mutationsAllowed: boolean; monetisationProvider: PaymentProvider},
): Promise<void> {
  const finance = new FinanceService(db, {
    monetisation: config.monetisation,
    providerConfigured: options.monetisationProvider.configured,
    publicApiUrl: config.publicApiUrl,
  })
  const {profileConfig, writeConfig, mutationsAllowed} = options
  const mutationGate = (reply: FastifyReply, requestId: string) => {
    if (mutationsAllowed) return true
    sendError(reply, 'CAPABILITY_DISABLED', 'Mutations disabled', requestId)
    return false
  }
  const contextFor = (request: FastifyRequest) => ({requestId: request.id, correlationId: request.id})
  const queryOf = (request: FastifyRequest) => (request.query ?? {}) as Record<string, any>
  const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store')

  app.get('/v1/me/finance/overview', {...profileConfig, schema: {querystring: {
    type: 'object', additionalProperties: false,
    properties: {month: {type: 'string', pattern: '^\\d{4}-\\d{2}$'}, timeZone: str(64), ...todayQuery},
  }}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = queryOf(request)
      const overview = await finance.overview(auth.accountId,
        {month: query.month, timeZone: query.timeZone, today: financeToday(query.today)})
      return noStore(reply).send(successEnvelope(overview, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load Finance overview') }
  })

  app.get('/v1/me/finance/settings', profileConfig, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      return noStore(reply).send(successEnvelope({settings: await finance.settings(auth.accountId)}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load Finance settings') }
  })

  app.put('/v1/me/finance/settings', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['defaultCurrency', 'businessName', 'businessEmail', 'businessAddress', 'taxId', 'invoicePrefix']),
    schema: {body: {type: 'object', additionalProperties: false, required: ['invoicePrefix'], properties: {
      defaultCurrency: {type: ['string', 'null'], pattern: '^[A-Z]{3}$'},
      businessName: nullableStr(120), businessEmail: nullableStr(200),
      businessAddress: nullableStr(500), taxId: nullableStr(60),
      invoicePrefix: {type: 'string', minLength: 1, maxLength: 12},
    }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const settings = await finance.updateSettings(auth.accountId, request.body as UpdateFinanceSettingsInput, contextFor(request))
      return noStore(reply).send(successEnvelope({settings}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to save Finance settings') }
  })

  app.get('/v1/me/finance/activity', {...profileConfig, schema: {querystring: {
    type: 'object', additionalProperties: false, properties: {
      q: str(200),
      kind: {type: 'string', enum: ['all', 'income', 'expense', 'invoices', 'creator', 'receipts']},
      currency, from: dateOnly, to: dateOnly,
      hasReceipt: {type: 'boolean'}, timeZone: str(64),
      category: {type: 'string', minLength: 1, maxLength: 40},
      uncategorised: {type: 'boolean'},
      limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: str(512),
    },
  }}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = queryOf(request)
      const page = await finance.activity(auth.accountId, {
        q: query.q, kind: query.kind, currency: query.currency, from: query.from, to: query.to,
        hasReceipt: typeof query.hasReceipt === 'boolean' ? query.hasReceipt : null,
        category: query.category,
        uncategorised: typeof query.uncategorised === 'boolean' ? query.uncategorised : null,
        timeZone: query.timeZone, limit: parseLimit(query.limit), cursor: decodeCursor(query.cursor),
      })
      return noStore(reply).send(successEnvelope(page, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load Finance activity') }
  })

  // Find 359: the segmented category bar. Manual entries only, exact
  // reconciliation, and the activity category/uncategorised filter above
  // is what a tapped segment applies to the ledger below it.
  app.get('/v1/me/finance/category-segments', {...profileConfig, schema: {querystring: {
    type: 'object', additionalProperties: false, properties: {
      month: {type: 'string', pattern: '^\\d{4}-\\d{2}$'},
      kind: {type: 'string', enum: ['income', 'expense']},
      currency, ...todayQuery,
    },
  }}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = queryOf(request)
      const segments = await finance.categorySegments(auth.accountId,
        {month: query.month, kind: query.kind, currency: query.currency, today: financeToday(query.today)})
      return noStore(reply).send(successEnvelope(segments, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load Finance category segments') }
  })

  app.post('/v1/me/finance/entries', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['idempotencyKey', ...Object.keys(entryProperties)]),
    schema: {body: {type: 'object', additionalProperties: false,
      required: ['kind', 'amountMinor', 'currency', 'occurredOn', 'title'],
      properties: {idempotencyKey: {type: 'string', minLength: 1, maxLength: 200}, ...entryProperties}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const outcome = await finance.createEntry(auth.accountId, request.body as CreateFinanceEntryInput, contextFor(request))
      return noStore(reply).code(outcome.created ? 201 : 200).send(successEnvelope({entry: outcome.entry}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create Finance entry') }
  })

  app.get('/v1/me/finance/entries/:entryId', {...profileConfig, schema: {params: idParams('entryId')}},
    async (request, reply) => {
      const auth = requireCapability(request, reply, 'social:read')
      if (!auth) return
      try {
        const {entryId} = request.params as {entryId: string}
        return noStore(reply).send(successEnvelope({entry: await finance.getEntry(auth.accountId, entryId)}, request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to load Finance entry') }
    })

  app.patch('/v1/me/finance/entries/:entryId', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['expectedVersion', ...Object.keys(entryProperties)]),
    schema: {params: idParams('entryId'), body: {type: 'object', additionalProperties: false,
      required: ['expectedVersion', 'kind', 'amountMinor', 'currency', 'occurredOn', 'title'],
      properties: {expectedVersion: {type: 'integer', minimum: 1}, ...entryProperties}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {entryId} = request.params as {entryId: string}
      const entry = await finance.updateEntry(auth.accountId, entryId, request.body as UpdateFinanceEntryInput, contextFor(request))
      return noStore(reply).send(successEnvelope({entry}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update Finance entry') }
  })

  const expectedVersionQuery = {type: 'object', additionalProperties: false, required: ['expectedVersion'],
    properties: {expectedVersion: {type: 'integer', minimum: 1}, ...todayQuery}}

  app.delete('/v1/me/finance/entries/:entryId', {
    ...writeConfig, schema: {params: idParams('entryId'), querystring: expectedVersionQuery},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {entryId} = request.params as {entryId: string}
      await finance.deleteEntry(auth.accountId, entryId, Number(queryOf(request).expectedVersion), contextFor(request))
      return noStore(reply).send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete Finance entry') }
  })

  app.get('/v1/me/finance/invoices', {...profileConfig, schema: {querystring: {
    type: 'object', additionalProperties: false, properties: {
      status: {type: 'string', enum: ['draft', 'sent', 'partially_paid', 'overdue', 'paid', 'void', 'all']},
      q: str(200), currency, ...todayQuery,
      limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: str(512),
    },
  }}}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const query = queryOf(request)
      const page = await finance.listInvoices(auth.accountId, {
        status: query.status, q: query.q, currency: query.currency,
        today: financeToday(query.today), limit: parseLimit(query.limit), cursor: decodeCursor(query.cursor),
      })
      return noStore(reply).send(successEnvelope(page, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to list invoices') }
  })

  app.post('/v1/me/finance/invoices', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['idempotencyKey', ...Object.keys(invoiceProperties)]),
    schema: {querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
      body: {type: 'object', additionalProperties: false, required: ['currency', 'clientName', 'lines'],
        properties: {idempotencyKey: {type: 'string', minLength: 1, maxLength: 200}, ...invoiceProperties}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const outcome = await finance.createInvoice(auth.accountId, request.body as CreateFinanceInvoiceInput,
        financeToday(queryOf(request).today), contextFor(request))
      return noStore(reply).code(outcome.created ? 201 : 200).send(successEnvelope({invoice: outcome.invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to create invoice') }
  })

  app.get('/v1/me/finance/invoices/:invoiceId', {...profileConfig, schema: {
    params: idParams('invoiceId'),
    querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
  }}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      const invoice = await finance.getInvoice(auth.accountId, invoiceId, financeToday(queryOf(request).today))
      return noStore(reply).send(successEnvelope({invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to load invoice') }
  })

  app.patch('/v1/me/finance/invoices/:invoiceId', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['expectedVersion', ...Object.keys(invoiceProperties)]),
    schema: {params: idParams('invoiceId'),
      querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
      body: {type: 'object', additionalProperties: false,
        required: ['expectedVersion', 'currency', 'clientName', 'lines'],
        properties: {expectedVersion: {type: 'integer', minimum: 1}, ...invoiceProperties}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      const invoice = await finance.updateInvoice(auth.accountId, invoiceId,
        request.body as UpdateFinanceInvoiceInput, financeToday(queryOf(request).today), contextFor(request))
      return noStore(reply).send(successEnvelope({invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to update invoice') }
  })

  app.delete('/v1/me/finance/invoices/:invoiceId', {
    ...writeConfig, schema: {params: idParams('invoiceId'), querystring: expectedVersionQuery},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      await finance.deleteInvoice(auth.accountId, invoiceId, Number(queryOf(request).expectedVersion),
        financeToday(queryOf(request).today), contextFor(request))
      return noStore(reply).send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete invoice') }
  })

  app.post('/v1/me/finance/invoices/:invoiceId/send', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['expectedVersion']),
    schema: {params: idParams('invoiceId'),
      querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
      body: expectedVersionBody},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      const expectedVersion = (request.body as {expectedVersion: number}).expectedVersion
      const today = financeToday(queryOf(request).today)
      const invoice = await finance.sendInvoice(auth.accountId, invoiceId, expectedVersion, today, contextFor(request))
      return noStore(reply).send(successEnvelope({invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to send invoice') }
  })

  app.post('/v1/me/finance/invoices/:invoiceId/void', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['expectedVersion']),
    schema: {params: idParams('invoiceId'),
      querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
      body: expectedVersionBody},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      const expectedVersion = (request.body as {expectedVersion: number}).expectedVersion
      const today = financeToday(queryOf(request).today)
      const invoice = await finance.voidInvoice(auth.accountId, invoiceId, expectedVersion, today, contextFor(request))
      return noStore(reply).send(successEnvelope({invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to void invoice') }
  })

  app.post('/v1/me/finance/invoices/:invoiceId/payments', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['idempotencyKey', 'amountMinor', 'paidOn', 'method', 'reference']),
    schema: {params: idParams('invoiceId'),
      querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
      body: {type: 'object', additionalProperties: false, required: ['amountMinor', 'paidOn', 'method'],
        properties: {
          idempotencyKey: {type: 'string', minLength: 1, maxLength: 200},
          amountMinor: {type: 'integer', minimum: 1},
          paidOn: dateOnly,
          method: {type: 'string', enum: ['bank_transfer', 'cash', 'card', 'other']},
          reference: nullableStr(120),
        }}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      const outcome = await finance.recordPayment(auth.accountId, invoiceId,
        request.body as RecordFinancePaymentInput, financeToday(queryOf(request).today), contextFor(request))
      return noStore(reply).code(outcome.created ? 201 : 200).send(successEnvelope({invoice: outcome.invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to record invoice payment') }
  })

  app.post('/v1/me/finance/invoices/:invoiceId/payments/:paymentId/void', {
    ...writeConfig,
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['invoiceId', 'paymentId'],
        properties: {invoiceId: {type: 'string', minLength: 1, maxLength: 80},
          paymentId: {type: 'string', minLength: 1, maxLength: 80}}},
      querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
    },
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId, paymentId} = request.params as {invoiceId: string; paymentId: string}
      const invoice = await finance.voidPayment(auth.accountId, invoiceId, paymentId,
        financeToday(queryOf(request).today), contextFor(request))
      return noStore(reply).send(successEnvelope({invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to void invoice payment') }
  })

  app.post('/v1/me/finance/invoices/:invoiceId/share', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['expiresInDays']),
    schema: {params: idParams('invoiceId'),
      body: {type: 'object', additionalProperties: false,
        properties: {expiresInDays: {type: 'integer', minimum: 1, maximum: 90}}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      const share = await finance.createShare(auth.accountId, invoiceId,
        (request.body as {expiresInDays?: number} | null)?.expiresInDays, contextFor(request))
      return noStore(reply).code(201).send(successEnvelope(share, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to share invoice') }
  })

  app.delete('/v1/me/finance/invoices/:invoiceId/share', {
    ...writeConfig, schema: {params: idParams('invoiceId'),
      querystring: {type: 'object', additionalProperties: false, properties: todayQuery}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const {invoiceId} = request.params as {invoiceId: string}
      const invoice = await finance.revokeShare(auth.accountId, invoiceId,
        financeToday(queryOf(request).today), contextFor(request))
      return noStore(reply).send(successEnvelope({invoice}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to unshare invoice') }
  })

  // The one public Finance route. The write rate limit (30/min) is the
  // tighter limit a money document deserves, and logLevel silent is
  // load-bearing: the default request logger writes the URL, and this
  // URL carries the token. no-store and noindex for the same reason.
  app.get('/v1/finance/invoices/share/:token', {
    ...writeConfig, logLevel: 'silent',
    schema: {params: {type: 'object', additionalProperties: false, required: ['token'],
      properties: {token: {type: 'string', minLength: 1, maxLength: 100}}}},
  }, async (request, reply) => {
    try {
      const {token} = request.params as {token: string}
      const invoice = await finance.sharedInvoice(token)
      return noStore(reply).header('X-Robots-Tag', 'noindex').send(successEnvelope(invoice, request.id))
    } catch (error) {
      reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'no-store')
      return mapError(reply, error, request.id, 'Unable to load this shared invoice')
    }
  })

  const creatorQuery = {type: 'object', additionalProperties: false, properties: {
    limit: {type: 'integer', minimum: 1, maximum: 50}, cursor: str(512), timeZone: str(64),
  }}

  app.get('/v1/me/finance/creator', {...profileConfig, schema: {querystring: creatorQuery}},
    async (request, reply) => {
      const auth = requireCapability(request, reply, 'social:read')
      if (!auth) return
      try {
        const query = queryOf(request)
        const creator = await finance.creator(auth.accountId,
          {limit: parseLimit(query.limit), cursor: decodeCursor(query.cursor), timeZone: query.timeZone})
        return noStore(reply).send(successEnvelope(creator, request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to load creator earnings') }
    })

  app.get('/v1/me/finance/creator/entries', {...profileConfig, schema: {querystring: creatorQuery}},
    async (request, reply) => {
      const auth = requireCapability(request, reply, 'social:read')
      if (!auth) return
      try {
        const query = queryOf(request)
        const page = await finance.activity(auth.accountId, {kind: 'creator',
          limit: parseLimit(query.limit), cursor: decodeCursor(query.cursor), timeZone: query.timeZone})
        return noStore(reply).send(successEnvelope(page, request.id))
      } catch (error) { return mapError(reply, error, request.id, 'Unable to load creator entries') }
    })

  app.get('/v1/me/finance/export', {...profileConfig, schema: {
    querystring: {type: 'object', additionalProperties: false, properties: todayQuery},
  }}, async (request, reply) => {
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      const exported = await finance.exportData(auth.accountId, financeToday(queryOf(request).today))
      return noStore(reply).send(successEnvelope(exported, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to export Finance data') }
  })

  app.delete('/v1/me/finance/data', {
    ...writeConfig,
    preValidation: rejectUnknownBody(['confirmation']),
    schema: {body: {type: 'object', additionalProperties: false, required: ['confirmation'],
      properties: {confirmation: {type: 'string', maxLength: 20}}}},
  }, async (request, reply) => {
    if (!mutationGate(reply, request.id)) return
    const auth = requireCapability(request, reply, 'social:read')
    if (!auth) return
    try {
      await finance.deleteData(auth.accountId, (request.body as {confirmation: unknown}).confirmation, contextFor(request))
      return noStore(reply).send(successEnvelope({deleted: true}, request.id))
    } catch (error) { return mapError(reply, error, request.id, 'Unable to delete Finance data') }
  })
}
