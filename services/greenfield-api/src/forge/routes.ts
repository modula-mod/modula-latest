/**
 * Forge HTTP routes (Founder Alpha).
 *
 * Every handler calls requireGreenfieldAuth first — the same helper text
 * the module routes use — so the Atlas generator classifies these routes
 * AUTHENTICATED (owner routes) and ADMIN (the /v1/admin/forge/* review
 * routes, by path). The publisher console's wrapper-auth pattern is
 * deliberately NOT copied here: it is what mislabelled those routes
 * PUBLIC in Atlas (#212).
 *
 * Review endpoints take the DRAFT id as :id: review rows are insert-only
 * audit rows created at decision time, so there is no review row to
 * address before the reviewer decides.
 */
import type {FastifyInstance, FastifyReply, FastifyRequest} from 'fastify'
import type {AppConfig} from '../config/index.js'
import type {ModulaDb} from '../database/client.js'
import type {GreenfieldSessionService} from '../sessions/service.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'
import multipart from '@fastify/multipart'
import {OPENING_MAX_VIDEO_BYTES} from '@modula/greenfield-module-manifest'
import {ForgeCodegenError} from './codegen.js'
import {ForgeService} from './service.js'
import type {GithubReleaseSource} from '../modules/github-release-sync-service.js'

type RouteConfig = Record<string, unknown>

const UUID_PARAM = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}

const DRAFT_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['moduleId', 'version', 'name', 'description', 'permissions'],
  properties: {
    moduleId: {type: 'string', minLength: 3, maxLength: 160},
    version: {type: 'string', minLength: 5, maxLength: 40},
    name: {type: 'string', minLength: 1, maxLength: 120},
    description: {type: 'string', minLength: 1, maxLength: 1000},
    contributionType: {type: 'string', enum: ['module', 'panel', 'game', 'plugin', 'extension', 'tool']},
    template: {type: 'string', minLength: 1, maxLength: 40},
    family: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'displayName'],
      properties: {
        id: {type: 'string', minLength: 1, maxLength: 120},
        displayName: {type: 'string', minLength: 1, maxLength: 80},
      },
    },
    bindings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['collection', 'mode', 'via', 'capabilities'],
        properties: {
          collection: {type: 'string', minLength: 1, maxLength: 300},
          mode: {type: 'string', enum: ['read', 'write']},
          via: {type: 'string', enum: ['records', 'function', 'action']},
          functionId: {type: 'string', minLength: 1, maxLength: 80},
          actionId: {type: 'string', minLength: 1, maxLength: 80},
          capabilities: {type: 'array', items: {type: 'string'}},
        },
      },
    },
    grants: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['collection', 'grantedTo', 'mode', 'via'],
        properties: {
          collection: {type: 'string', minLength: 1, maxLength: 300},
          grantedTo: {type: 'string', minLength: 1, maxLength: 160},
          mode: {type: 'string', enum: ['read', 'write']},
          via: {type: 'string', enum: ['records', 'function', 'action']},
        },
      },
    },
    links: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'route', 'label'],
        properties: {
          target: {type: 'string', minLength: 1, maxLength: 160},
          route: {type: 'string', minLength: 1, maxLength: 200},
          label: {type: 'string', minLength: 1, maxLength: 80},
          context: {type: 'object', additionalProperties: {type: 'string'}},
        },
      },
    },
    browserPermissions: {type: 'array', items: {type: 'string', enum: ['activeTab', 'storage', 'scripting', 'contextMenus']}},
    permissions: {
      anyOf: [
        {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['permission', 'reason'],
            properties: {
              permission: {type: 'string', minLength: 1, maxLength: 200},
              reason: {type: 'string', minLength: 4, maxLength: 300},
            },
          },
        },
        {type: 'array', items: {type: 'string', minLength: 1, maxLength: 120}},
      ],
    },
    collections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 80},
          title: {type: 'string', minLength: 1, maxLength: 120},
          fields: {type: 'array', items: {type: 'object', additionalProperties: true}},
        },
      },
    },
    functions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'executionMode', 'mutating'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 80},
          title: {type: 'string', minLength: 1, maxLength: 120},
          executionMode: {type: 'string', enum: ['host', 'server']},
          mutating: {type: 'boolean'},
          capabilities: {type: 'array', items: {type: 'string'}},
        },
      },
    },
    newsroom: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['editorId', 'kind', 'audience', 'blocks', 'title'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 300},
          title: {type: 'string', minLength: 1, maxLength: 120},
          description: {type: 'string', minLength: 1, maxLength: 1000},
          platforms: {type: 'array', minItems: 1, maxItems: 5, items: {type: 'string', enum: ['ios', 'android', 'web', 'desktop', 'server']}},
          enabledByDefault: {type: 'boolean'},
          editorId: {type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-z][a-z0-9-]*$'},
          kind: {type: 'string', enum: ['announcement', 'release-note', 'paper']},
          audience: {type: 'string', enum: ['module-installers', 'everyone', 'test-group']},
          blocks: {type: 'array', minItems: 1, maxItems: 6, items: {type: 'string', enum: ['wordmark', 'headline', 'standfirst', 'story', 'summary', 'button']}},
        },
      },
    },
    // Browser-extension draft section (design §3.6). Coarse gate only —
    // the parser (codegen.ts) is the strict gate: host patterns, the
    // 5,000-rule / 64KB-CSS / 4-action caps, https-only templates and the
    // no-script rules all live there, mirroring the newsroom entry above.
    browserExtensions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['extensionId', 'title', 'description', 'platforms', 'matches'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 300},
          title: {type: 'string', minLength: 1, maxLength: 120},
          description: {type: 'string', minLength: 1, maxLength: 1000},
          platforms: {type: 'array', minItems: 1, maxItems: 5, items: {type: 'string', enum: ['ios', 'android', 'web', 'desktop', 'server']}},
          enabledByDefault: {type: 'boolean'},
          extensionId: {type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-z][a-z0-9-]*$'},
          matches: {type: 'array', minItems: 1, items: {type: 'string', minLength: 1, maxLength: 253}},
          blockRules: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              required: ['trigger', 'action'],
              properties: {
                trigger: {type: 'object', additionalProperties: true},
                action: {type: 'object', additionalProperties: true},
              },
            },
          },
          css: {type: 'string'},
          pageActions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'title', 'kind'],
              properties: {
                id: {type: 'string', minLength: 1, maxLength: 80},
                title: {type: 'string', minLength: 1, maxLength: 120},
                kind: {type: 'string', enum: ['open_url', 'share_to_modula']},
                urlTemplate: {type: 'string', minLength: 1, maxLength: 2000},
                // Accepted by the parser/validator/projection (symbol ≤40);
                // the route schema must admit it too, or a draft with a
                // symbol'd action fails with a bare 400 before the parser.
                symbol: {type: 'string', minLength: 1, maxLength: 40},
              },
            },
          },
          reader: {
            type: 'object',
            additionalProperties: false,
            properties: {
              hideImages: {type: 'boolean'},
              font: {type: 'string', enum: ['serif', 'sans', 'rounded']},
            },
          },
        },
      },
    },
    // Opening-experience draft section (module opening experience).
    // Coarse gate only — the parser (codegen.ts) is the strict gate: the
    // §6 rules, the caps and the text-only media rule all live there,
    // mirroring the newsroom / browserExtensions entries above.
    effects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['effectId', 'title', 'description', 'category', 'spec'],
        properties: {
          effectId: {type: 'string', minLength: 3, maxLength: 80, pattern: '^[a-z][a-z0-9-]*$'},
          title: {type: 'string', minLength: 1, maxLength: 80},
          description: {type: 'string', minLength: 1, maxLength: 500},
          category: {type: 'string', enum: ['colour', 'light', 'vintage', 'mono', 'mood', 'portrait', 'seasonal', 'fun']},
          spec: {type: 'object'},
          previewAssetUrl: {type: 'string', minLength: 1, maxLength: 2000},
          surfaces: {type: 'array', minItems: 1, maxItems: 3, items: {type: 'string', enum: ['stories', 'reels', 'camera']}},
        },
      },
    },
    // Opening-experience draft section (module opening experience).
    // Coarse gate only — the parser (codegen.ts) is the strict gate: the
    // §6 rules, the caps and the text-only media rule all live there,
    // mirroring the newsroom / browserExtensions entries above.
    opening: {
      type: 'object',
      additionalProperties: false,
      properties: {
        splash: {type: 'object'},
        intro: {type: 'object'},
        tutorial: {type: 'object'},
        whatsNew: {type: 'object'},
        checklist: {type: 'object'},
        permissionsPrimer: {type: 'object'},
        firstRunSetup: {type: 'object'},
        quickStart: {type: 'object'},
        announcement: {type: 'object'},
        feedbackPrompt: {type: 'object'},
        replay: {type: 'object'},
      },
    },
    monetisation: {
      type: 'object',
      additionalProperties: false,
      required: ['mode'],
      properties: {
        mode: {type: 'string', enum: ['free', 'ads', 'premium', 'ads+premium']},
        ads: {
          type: 'object',
          additionalProperties: false,
          properties: {
            slots: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['id', 'format'],
                properties: {
                  id: {type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-z][a-z0-9-]*$'},
                  format: {type: 'string', enum: ['banner', 'interstitial', 'rewarded']},
                  placement: {type: 'string', minLength: 1, maxLength: 200},
                },
              },
            },
            provider: {type: 'string', enum: ['modula-house']},
          },
        },
        premium: {
          type: 'object',
          additionalProperties: false,
          properties: {
            priceMinor: {type: 'integer'},
            currency: {type: 'string', pattern: '^[A-Z]{3}$'},
            model: {type: 'string', enum: ['one-time', 'subscription']},
            trialDays: {type: 'integer', minimum: 0, maximum: 365},
            entitlement: {type: 'string', minLength: 1, maxLength: 220},
            removesAds: {type: 'boolean'},
          },
        },
      },
    },
    // Module surfaces (v8). Coarse gate only - the parser
    // (codegen-surfaces.ts) is the strict gate: ids, surfaces,
    // capabilities, item shapes and the composer permission rule.
    profileTabs: {type: 'array', maxItems: 8, items: {type: 'object', additionalProperties: true}},
    widgets: {type: 'array', maxItems: 12, items: {type: 'object', additionalProperties: true}},
    boardSurfaces: {type: 'array', maxItems: 8, items: {type: 'object', additionalProperties: true}},
    composerPanels: {type: 'array', maxItems: 8, items: {type: 'object', additionalProperties: true}},
    blocks: {type: 'array', items: {type: 'object', additionalProperties: true}},
    dashboard: {type: 'object', additionalProperties: true},
    scoring: {type: 'object', additionalProperties: true},
    surface: {type: 'string', minLength: 1, maxLength: 120},
    systemImage: {type: 'string', minLength: 1, maxLength: 120},
    frameHeightPt: {type: 'number'},
    items: {type: 'object', additionalProperties: true},
    glance: {type: 'object', additionalProperties: true},
    composer: {type: 'object', additionalProperties: true},
    utility: {type: 'object', additionalProperties: true},
    game: {type: 'object', additionalProperties: true},
    orientation: {type: 'string', enum: ['portrait', 'landscape']},
    touchControls: {type: 'string', minLength: 1, maxLength: 40},
    graphics: {type: 'string', enum: ['2d', '3d']},
    target: {type: 'object', additionalProperties: true},
    rules: {type: 'array', items: {type: 'object', additionalProperties: true}},
    hooks: {type: 'array', items: {type: 'object', additionalProperties: true}},
    keyFields: {type: 'array', items: {type: 'string'}},
    onDuplicate: {type: 'string', enum: ['block', 'flag']},
    audited: {type: 'object', additionalProperties: true},
    digest: {type: 'object', additionalProperties: true},
    archive: {type: 'object', additionalProperties: true},
    matches: {type: 'array', items: {type: 'string'}},
    blockRules: {type: 'array', items: {type: 'object', additionalProperties: true}},
    css: {type: 'string'},
    pageActions: {type: 'array', items: {type: 'object', additionalProperties: true}},
    reader: {type: 'object', additionalProperties: true},
    popup: {type: 'object', additionalProperties: true},
    storageKey: {type: 'string', minLength: 1, maxLength: 120},
    password: {type: 'object', additionalProperties: true},
    darkMode: {type: 'object', additionalProperties: true},
    cleaner: {type: 'object', additionalProperties: true},
    readerSpec: {type: 'object', additionalProperties: true},
    // Tool draft section (design §1.6). Coarse gate only — the
    // parser (codegen.ts) is the strict gate: the single-host
    // rule, ai.generate@1-only capabilities, the 13 contribution
    // kinds, operation/rule shapes and binding restrictions.
    host: {
      type: 'object',
      additionalProperties: false,
      required: ['moduleId', 'versionRange'],
      properties: {
        moduleId: {type: 'string', minLength: 3, maxLength: 160},
        versionRange: {type: 'string', minLength: 1, maxLength: 80},
      },
    },
    hostCapabilities: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'version', 'required'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 120},
          version: {type: 'string', minLength: 1, maxLength: 20},
          required: {type: 'boolean'},
          fallback: {type: 'string', minLength: 1, maxLength: 200},
        },
      },
    },
    contributions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'kind', 'extensionPoint'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 300},
          title: {type: 'string', minLength: 1, maxLength: 80},
          kind: {type: 'string', minLength: 1, maxLength: 40},
          extensionPoint: {type: 'string', minLength: 1, maxLength: 300},
          actionId: {type: 'string', minLength: 1, maxLength: 80},
          functionId: {type: 'string', minLength: 1, maxLength: 80},
          viewId: {type: 'string', minLength: 1, maxLength: 80},
          requiredCapability: {type: 'string', minLength: 1, maxLength: 120},
          priority: {type: 'number'},
        },
      },
    },
    operations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind', 'contributionId', 'input', 'output'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 80},
          kind: {type: 'string', minLength: 1, maxLength: 40},
          contributionId: {type: 'string', minLength: 1, maxLength: 300},
          input: {type: 'string', enum: ['note', 'selection', 'record']},
          output: {type: 'string', enum: ['preview', 'insert', 'apply']},
          targetLanguage: {type: 'string', minLength: 2, maxLength: 5},
          tone: {type: 'string', minLength: 1, maxLength: 40},
        },
      },
    },
    extensionPoints: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'contributionKinds'],
        properties: {
          id: {type: 'string', minLength: 1, maxLength: 300},
          title: {type: 'string', minLength: 1, maxLength: 80},
          contributionKinds: {type: 'array', items: {type: 'string', minLength: 1, maxLength: 40}},
          requiredCapability: {type: 'string', minLength: 1, maxLength: 120},
          maxContributions: {type: 'number'},
        },
      },
    },
    sourceRepository: {type: 'string', minLength: 1, maxLength: 160, pattern: '^modula-mod/[a-z0-9][a-z0-9-]*$'},
    sourceCommit: {type: 'string', pattern: '^[0-9a-f]{40}$'},
    // Product dependencies (module-dependencies DESIGN §2/§6). Coarse gate
    // only — the parser (codegen.ts) is the strict gate.
    dependencies: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['moduleId', 'versionRange'],
        properties: {
          moduleId: {type: 'string', minLength: 3, maxLength: 160},
          versionRange: {type: 'string', minLength: 1, maxLength: 100},
          optional: {type: 'boolean'},
          reason: {type: 'string', maxLength: 300},
        },
      },
  },
  },
}

const SIGNATURE_BODY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  // `signature` is NOT required at the schema level: a missing signature
  // must reach the service so it is refused as FORGE_SIGNATURE_REQUIRED
  // (400, envelope) instead of a bare Fastify 400.
  properties: {
    signature: {
      type: 'object',
      additionalProperties: false,
      required: ['algorithm', 'keyId', 'value'],
      properties: {
        algorithm: {type: 'string', const: 'Ed25519'},
        keyId: {type: 'string', minLength: 3, maxLength: 160, pattern: '^[A-Za-z0-9._:-]+$'},
        value: {type: 'string', minLength: 86, maxLength: 86, pattern: '^[A-Za-z0-9_-]+$'},
      },
    },
  },
}

async function requireGreenfieldAuth(request: FastifyRequest, reply: FastifyReply, sessions: GreenfieldSessionService) {
  const rawHeader = request.headers.authorization
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const auth = token ? await sessions.resolveAccess(token) : null
  if (!auth) {
    reply.code(statusForError('UNAUTHENTICATED')).send(failureEnvelope('UNAUTHENTICATED', 'Authentication required', request.id))
    return null
  }
  return auth
}

function sendError(reply: FastifyReply, code: string, message: string, requestId: string, details?: Record<string, unknown>) {
  return reply.code(statusForError(code as never)).send(failureEnvelope(code as never, message, requestId, details ? {details} : undefined))
}

function sendMapped(reply: FastifyReply, error: unknown, requestId: string, fallback: string) {
  // Forge refusal codes travel in the envelope details; the HTTP status
  // uses the frozen v1 contract (no 422 exists there), so ungeneratable
  // is VALIDATION_FAILED (400) with forgeCode FORGE_UNGENERATABLE, and
  // stale-approval / not-approved refusals are CONFLICT (409) with their
  // forgeCode. Clients must read details.forgeCode, not the status alone.
  if (error instanceof ForgeCodegenError) {
    const status = error.forgeCode === 'FORGE_APPROVAL_STALE' || error.forgeCode === 'FORGE_NOT_APPROVED'
      ? 'CONFLICT'
      : 'VALIDATION_FAILED'
    return sendError(reply, status, error.message, requestId, {forgeCode: error.forgeCode})
  }
  const code = error && typeof error === 'object' && 'code' in error ? (error as {code: unknown}).code : 'SERVER_ERROR'
  if (
    typeof code === 'string' &&
    ['VALIDATION_FAILED', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'CAPABILITY_UNAVAILABLE', 'CAPABILITY_DISABLED', 'UNAUTHENTICATED', 'RATE_LIMITED'].includes(code)
  ) {
    return sendError(reply, code, error instanceof Error ? error.message : fallback, requestId)
  }
  return sendError(reply, 'SERVER_ERROR', fallback, requestId)
}

function idempotencyKey(request: FastifyRequest): string | null {
  const raw = request.headers['idempotency-key']
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export async function registerForgeRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  sessions: GreenfieldSessionService,
  routeConfig: {profileConfig: RouteConfig; writeConfig: RouteConfig; githubReleaseSource?: GithubReleaseSource},
): Promise<void> {
  // Multipart for the draft asset upload only: the plugin adds a parser
  // for multipart/form-data and nothing else, so the JSON routes are
  // untouched. The plugin fileSize limit is the largest single asset
  // (OPENING_MAX_VIDEO_BYTES, the video cap): its 1 MiB default would
  // refuse every legal upload over 1 MiB before the handler sees it. A
  // file past that limit still fails inside the envelope: the plugin
  // error surfaces on the part stream, the handler catches it, and the
  // per-kind caps are enforced by the service.
  await app.register(multipart, {limits: {fileSize: OPENING_MAX_VIDEO_BYTES}})
  const service = new ForgeService(db, config, routeConfig.githubReleaseSource)
  const params = (request: FastifyRequest) => request.params as {id?: string}
  const draftId = (request: FastifyRequest) => String(params(request).id ?? '')

  app.post('/v1/forge/drafts', {...routeConfig.writeConfig, schema: {body: DRAFT_BODY_SCHEMA}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const result = await service.createDraft(auth.accountId, request.body ?? {}, idempotencyKey(request))
      return reply.code(result.replayed ? 200 : 201).send(successEnvelope(result.draft, request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge draft creation failed')
    }
  })

  // DESIGN §7 (module dependencies): the caller's Forge drafts + summary.
  app.get('/v1/forge/drafts', {...routeConfig.profileConfig}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.listOwnDrafts(auth.accountId), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge draft listing failed')
    }
  })

  app.get('/v1/forge/drafts/:id', {...routeConfig.profileConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.getDraft(auth.accountId, draftId(request)), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge draft lookup failed')
    }
  })

  app.patch('/v1/forge/drafts/:id', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}, body: {type: 'object', additionalProperties: false, properties: JSON.parse(JSON.stringify(DRAFT_BODY_SCHEMA.properties))}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.patchDraft(auth.accountId, draftId(request), request.body ?? {}), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge draft update failed')
    }
  })

  app.post('/v1/forge/drafts/:id/assets', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      // multipart/form-data with a `slot` text field (the declared opening
      // slot, e.g. splash.media) and one `file` part. No body schema: a
      // multipart body cannot be JSON-schema validated, and the parts are
      // read explicitly below so every refusal stays in the envelope.
      let slot: string | null = null
      let file: {bytes: Buffer; mime: string} | null = null
      try {
        for await (const part of request.parts()) {
          if (part.type === 'field') {
            if (part.fieldname === 'slot' && slot === null) slot = part.value as string
          } else if (part.type === 'file') {
            if (part.fieldname !== 'file' || file !== null) {
              throw new Error('A single file part named file is required')
            }
            const chunks: Buffer[] = []
            let total = 0
            for await (const chunk of part.file) {
              total += (chunk as Buffer).length
              if (total > OPENING_MAX_VIDEO_BYTES) {
                throw new Error(`Upload exceeds the ${OPENING_MAX_VIDEO_BYTES} byte single-asset cap`)
              }
              chunks.push(chunk as Buffer)
            }
            file = {bytes: Buffer.concat(chunks), mime: part.mimetype}
          }
        }
      } catch (error) {
        return sendError(reply, 'VALIDATION_FAILED', error instanceof Error ? error.message : 'Multipart upload could not be read', request.id)
      }
      if (slot === null || !slot.trim()) {
        return sendError(reply, 'VALIDATION_FAILED', 'Multipart field slot is required', request.id)
      }
      if (file === null) {
        return sendError(reply, 'VALIDATION_FAILED', 'Multipart file part file is required', request.id)
      }
      const result = await service.uploadDraftAsset(auth.accountId, draftId(request), slot.trim(), file.bytes, file.mime)
      return reply.code(result.replaced ? 200 : 201).send(successEnvelope(result.asset, request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge draft asset upload failed')
    }
  })

  app.post('/v1/forge/drafts/:id/generate', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}, body: {type: 'object', additionalProperties: false}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.generate(auth.accountId, draftId(request)), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge codegen failed')
    }
  })

  app.post('/v1/forge/drafts/:id/validate', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}, body: {type: 'object', additionalProperties: false}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.validate(auth.accountId, draftId(request)), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge validation failed')
    }
  })

  app.post('/v1/forge/drafts/:id/submit-for-review', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}, body: {type: 'object', additionalProperties: false}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.submitForReview(auth.accountId, draftId(request)), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge submit for review failed')
    }
  })

  app.get('/v1/admin/forge/reviews', {...routeConfig.profileConfig}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.listReviewQueue(auth.accountId), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge review queue lookup failed')
    }
  })

  app.post('/v1/admin/forge/reviews/:id/approve', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}, body: {type: 'object', additionalProperties: false, properties: {reason: {type: 'string', maxLength: 500}}}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.approve(auth.accountId, draftId(request), (request.body as {reason?: unknown} | null)?.reason), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge approval failed')
    }
  })

  app.post('/v1/admin/forge/reviews/:id/reject', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}, body: {type: 'object', additionalProperties: false, required: ['reason'], properties: {reason: {type: 'string', minLength: 1, maxLength: 500}}}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.reject(auth.accountId, draftId(request), (request.body as {reason?: unknown} | null)?.reason), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge rejection failed')
    }
  })

  app.post('/v1/forge/drafts/:id/publish', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}, body: SIGNATURE_BODY_SCHEMA}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.publish(auth.accountId, draftId(request), request.body ?? {}), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge publish failed')
    }
  })

  app.post('/v1/forge/drafts/:id/submit-release-job', {
    ...routeConfig.writeConfig,
    schema: {
      params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}},
      body: {type: 'object', additionalProperties: false, required: ['releasePackageSha256'], properties: {
        releasePackageSha256: {type: 'string', pattern: '^[0-9a-f]{64}$'},
      }},
    },
  }, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      const body = request.body as {releasePackageSha256: string}
      return reply.send(successEnvelope(await service.submitReleaseJob(auth.accountId, draftId(request), body.releasePackageSha256), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge release-job submission failed')
    }
  })

  app.post('/v1/forge/families/:id/validate', {...routeConfig.writeConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: {type: 'string', minLength: 1, maxLength: 120, pattern: '^[a-z][a-z0-9-]*$'}}}, body: {type: 'object', additionalProperties: false}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.validateFamily(auth.accountId, String(params(request).id ?? '')), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge family validation failed')
    }
  })

  app.get('/v1/forge/drafts/:id/status', {...routeConfig.profileConfig, schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: UUID_PARAM}}}}, async (request, reply) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    try {
      return reply.send(successEnvelope(await service.getDraftStatus(auth.accountId, draftId(request)), request.id))
    } catch (error) {
      return sendMapped(reply, error, request.id, 'Forge draft status lookup failed')
    }
  })
}
