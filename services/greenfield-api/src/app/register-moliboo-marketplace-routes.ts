import type {FastifyInstance} from 'fastify'

import type {AppConfig} from '../config/env.js'
import type {ModulaDb} from '../database/client.js'
import {MolibooMarketplaceService} from '../domains/moliboo-marketplace/service.js'
import {requireCapability} from '../security/auth-context.js'
import {failureEnvelope, statusForError, successEnvelope} from '../transport/envelope.js'

function mapError(reply: any, error: any, requestId: string, fallback: string) {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : 'SERVER_ERROR'
  const allowed = new Set([
    'VALIDATION_FAILED', 'INVALID_CURSOR', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT',
    // The honest no-payment boundary: a priced listing records a price
    // only; there is no payment path, so adoption/acquire refuse here.
    'PURCHASE_NOT_AVAILABLE',
  ])
  const publicCode = allowed.has(code) ? code : 'SERVER_ERROR'
  return reply.code(statusForError(publicCode as any)).send(failureEnvelope(publicCode as any,
    publicCode === 'SERVER_ERROR' ? fallback : error instanceof Error ? error.message : fallback, requestId))
}

const uuidParam = {type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const certificateIdParam = {type: 'string', pattern: '^MLB-CERT-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'}
const characterIdParam = {type: 'string', pattern: '^moliboo\\.[0-9]{1,4}$'}
const distributionModel = {type: 'string', enum: ['open', 'limited', 'one_of_one', 'exclusive', 'creator_release', 'commission', 'seasonal', 'licensed']}
const rarity = {type: 'string', enum: ['common', 'rare', 'epic', 'legendary']}
const listingType = {type: 'string', enum: ['adoption', 'accessory', 'limited_edition', 'creator']}
const pageQuery = {
  type: 'object', additionalProperties: false,
  properties: {
    cursor: {type: 'string', maxLength: 512},
    limit: {type: 'integer', minimum: 1, maximum: 50, default: 20},
  },
}

/**
 * MOLIBOO-MARKETPLACE-01. Adoption, accessories, limited editions and
 * creator publication (master doc §10). Server side only.
 *
 * * Public catalogue reads need no auth; adoption, ownership and creator
 *   submission are authed; review and catalogue management are admin:ops.
 * * NO payments: priced listings record a price only. Adopting or
 *   acquiring a priced listing returns 409 PURCHASE_NOT_AVAILABLE.
 * * A Personal Genesis companion is never adoptable: no Marketplace
 *   listing can reference one, and adopt() rejects any MLB-GEN- id.
 * * Equip stays on the existing PUT /v1/me/moliboos/outfit — acquiring
 *   an accessory or adopting a character only grants the underlying
 *   item in the existing inventory.
 */
export async function registerMolibooMarketplaceRoutes(
  app: FastifyInstance,
  db: ModulaDb,
  config: AppConfig,
  options: {feedConfig: Record<string, any>; writeConfig: Record<string, any>},
): Promise<void> {
  const marketplace = new MolibooMarketplaceService(db)
  const read = (extra: Record<string, any> = {}) => ({...options.feedConfig, ...extra})
  const write = (extra: Record<string, any> = {}) => ({...options.writeConfig, ...extra})
  const handle = (
    cap: 'social:read' | 'profile:customize' | 'admin:ops',
    fallback: string,
    fn: (accountId: string, request: any) => Promise<unknown>,
    status = 200,
  ) =>
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, cap)
      if (!auth) return
      try {
        return reply.code(status).send(successEnvelope(await fn(auth.accountId, request), request.id))
      } catch (error) {
        return mapError(reply, error, request.id, fallback)
      }
    }
  const publicHandle = (fallback: string, fn: (request: any) => Promise<unknown>) =>
    async (request: any, reply: any) => {
      try {
        return reply.send(successEnvelope(await fn(request), request.id))
      } catch (error) {
        return mapError(reply, error, request.id, fallback)
      }
    }

  // ---- public catalogue ----

  app.get('/v1/moliboos/marketplace/listings', read({
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          ...pageQuery.properties,
          kind: listingType,
          rarity,
          distribution: distributionModel,
          characterId: characterIdParam,
        },
      },
    },
  }), publicHandle('Unable to load marketplace listings', request =>
    marketplace.listListings(request.query as any)))

  app.get('/v1/moliboos/marketplace/listings/:listingId', read({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['listingId'],
        properties: {listingId: uuidParam},
      },
    },
  }), publicHandle('Unable to load marketplace listing', request =>
    marketplace.getListing((request.params as {listingId: string}).listingId)))

  app.get('/v1/moliboos/marketplace/editions', read({
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          ...pageQuery.properties,
          characterId: characterIdParam,
        },
      },
    },
  }), publicHandle('Unable to load marketplace editions', request =>
    marketplace.listEditions(request.query as any)))

  app.get('/v1/moliboos/marketplace/editions/:editionId', read({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['editionId'],
        properties: {editionId: uuidParam},
      },
    },
  }), publicHandle('Unable to load marketplace edition', request =>
    marketplace.getEdition((request.params as {editionId: string}).editionId)))

  app.get('/v1/moliboos/marketplace/accessories', read({
    schema: {querystring: pageQuery},
  }), publicHandle('Unable to load marketplace accessories', request =>
    marketplace.listAccessories(request.query as any)))

  app.get('/v1/moliboos/marketplace/accessories/:accessoryId', read({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['accessoryId'],
        properties: {accessoryId: uuidParam},
      },
    },
  }), publicHandle('Unable to load marketplace accessory', request =>
    marketplace.getAccessory((request.params as {accessoryId: string}).accessoryId)))

  // Read-only P0 wardrobe catalogue. Optional auth: unauthenticated
  // callers see free/earnable, an authenticated caller also sees which
  // exact pieces they already own. No prices or checkout exist here.
  app.get('/v1/moliboos/wardrobe/catalogue', read({
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          slot: {type: 'string', enum: ['headwear', 'hair', 'face', 'top', 'outerwear', 'bottom', 'footwear', 'back', 'handheld', 'aura']},
          family: {type: 'string', minLength: 1, maxLength: 64},
          access: {type: 'string', enum: ['free', 'earnable']},
        },
      },
    },
  }), publicHandle('Unable to load the Moliboo wardrobe catalogue', request =>
    marketplace.wardrobeCatalogue(request.auth?.accountId ?? null, request.query as any)))

  // Public certificate verification (QR-code target). Registry facts only.
  app.get('/v1/moliboos/marketplace/certificates/:certificateId', read({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['certificateId'],
        properties: {certificateId: certificateIdParam},
      },
    },
  }), publicHandle('Unable to verify certificate', request =>
    marketplace.verifyCertificateByRegistryId((request.params as {certificateId: string}).certificateId)))

  // ---- adoption & ownership ----

  app.post('/v1/me/moliboos/marketplace/adoptions', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['listingId'],
        properties: {listingId: {type: 'string', maxLength: 128}},
      },
    },
  }), handle('profile:customize', 'Unable to adopt this Moliboo', (accountId, request) =>
    marketplace.adopt(accountId, request.body), 201))

  app.get('/v1/me/moliboos/marketplace/adoptions', read(), handle('social:read', 'Unable to load your adoptions', accountId =>
    marketplace.listMyAdoptions(accountId)))

  app.get('/v1/me/moliboos/marketplace/accessories', read(), handle('social:read', 'Unable to load your accessories', accountId =>
    marketplace.listMyAccessories(accountId)))

  app.post('/v1/me/moliboos/marketplace/accessories/:accessoryId/acquire', write({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['accessoryId'],
        properties: {accessoryId: uuidParam},
      },
      body: {
        type: 'object', additionalProperties: false,
        properties: {listingId: {type: 'string', maxLength: 128}},
      },
    },
  }), handle('profile:customize', 'Unable to acquire this accessory', (accountId, request) =>
    marketplace.acquireAccessory(accountId, (request.params as {accessoryId: string}).accessoryId, request.body), 201))

  // ---- creator characters ----

  app.post('/v1/me/moliboos/marketplace/creator-characters', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['name', 'personality'],
        properties: {
          name: {type: 'string', minLength: 1, maxLength: 80},
          description: {type: 'string', maxLength: 1000},
          personality: {type: 'object'},
        },
      },
    },
  }), handle('profile:customize', 'Unable to create this Creator character', (accountId, request) =>
    marketplace.createCreatorCharacter(accountId, request.body), 201))

  app.get('/v1/me/moliboos/marketplace/creator-characters', read(), handle('social:read', 'Unable to load your Creator characters', accountId =>
    marketplace.listMyCreatorCharacters(accountId)))

  app.post('/v1/me/moliboos/marketplace/creator-characters/:id/submit', write({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['id'],
        properties: {id: uuidParam},
      },
    },
  }), handle('profile:customize', 'Unable to submit this Creator character', (accountId, request) =>
    marketplace.submitCreatorCharacter(accountId, (request.params as {id: string}).id)))

  // ---- admin: review & catalogue management ----

  app.get('/v1/admin/moliboos/marketplace/creator-characters', read({
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          status: {type: 'string', enum: ['draft', 'submitted', 'approved', 'rejected', 'published']},
        },
      },
    },
  }), handle('admin:ops', 'Unable to load the Creator review queue', (_accountId, request) =>
    marketplace.listCreatorQueue(request.query as any)))

  app.post('/v1/admin/moliboos/marketplace/creator-characters/:id/review', write({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['id'],
        properties: {id: uuidParam},
      },
      body: {
        type: 'object', additionalProperties: false, required: ['decision'],
        properties: {
          decision: {type: 'string', enum: ['approve', 'reject']},
          note: {type: 'string', maxLength: 1000},
        },
      },
    },
  }), handle('admin:ops', 'Unable to review this Creator character', (accountId, request) =>
    marketplace.reviewCreatorCharacter(accountId, (request.params as {id: string}).id, request.body)))

  app.post('/v1/admin/moliboos/marketplace/listings', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['listingType', 'distributionModel'],
        properties: {
          listingType: listingType,
          characterId: characterIdParam,
          creatorCharacterId: uuidParam,
          editionId: uuidParam,
          accessoryId: uuidParam,
          priceAmountMinor: {type: 'integer', minimum: 0},
          priceCurrency: {type: 'string', pattern: '^[A-Z]{3}$'},
          distributionModel: distributionModel,
          rarity,
          supplyTotal: {type: 'integer', minimum: 1, maximum: 10000},
          status: {type: 'string', enum: ['draft', 'active', 'paused', 'sold_out', 'withdrawn']},
        },
      },
    },
  }), handle('admin:ops', 'Unable to create this listing', (accountId, request) =>
    marketplace.createListing(accountId, request.body), 201))

  // Admin edition / accessory creation: these two endpoints were not in
  // the original brief's list, but without them an admin can list an
  // edition or accessory that has no way to come into existence. They
  // are admin:ops-only and create catalogue rows, never prices-as-payment.
  app.post('/v1/admin/moliboos/marketplace/editions', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false,
        required: ['characterId', 'name', 'distributionModel', 'rarity', 'supplyTotal'],
        properties: {
          characterId: characterIdParam,
          name: {type: 'string', minLength: 1, maxLength: 80},
          distributionModel: distributionModel,
          rarity,
          supplyTotal: {type: 'integer', minimum: 1, maximum: 10000},
          status: {type: 'string', enum: ['upcoming', 'active', 'sold_out', 'closed']},
        },
      },
    },
  }), handle('admin:ops', 'Unable to create this edition', (accountId, request) =>
    marketplace.createEdition(accountId, request.body), 201))

  app.post('/v1/admin/moliboos/marketplace/accessories', write({
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['itemId', 'sku', 'distributionModel'],
        properties: {
          itemId: {type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{1,159}$'},
          sku: {type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,63}$'},
          priceAmountMinor: {type: 'integer', minimum: 0},
          priceCurrency: {type: 'string', pattern: '^[A-Z]{3}$'},
          distributionModel: distributionModel,
        },
      },
    },
  }), handle('admin:ops', 'Unable to create this accessory', (accountId, request) =>
    marketplace.createAccessory(accountId, request.body), 201))

  app.post('/v1/admin/moliboos/marketplace/certificates/:certificateId/signature', write({
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['certificateId'],
        properties: {certificateId: certificateIdParam},
      },
      body: {
        type: 'object', additionalProperties: false, required: ['signature', 'keyId'],
        properties: {
          signature: {type: 'string', pattern: '^[A-Za-z0-9_-]{86}$'},
          keyId: {type: 'string', minLength: 1, maxLength: 128},
        },
      },
    },
  }), handle('admin:ops', 'Unable to apply certificate signature', (_accountId, request) =>
    marketplace.applySignature({
      certificateRegistryId: (request.params as {certificateId: string}).certificateId,
      signature: (request.body as any)?.signature,
      keyId: (request.body as any)?.keyId,
    })))
}
