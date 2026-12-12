import {randomUUID} from 'node:crypto'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {validateEffectDefinition} from '../src/domains/effects/spec.js'
import {validateGlbAsset, validateEffectSpec} from '../src/domains/effects/spec.js'
import {EffectsService} from '../src/domains/effects/service.js'
import {configureRegistryTestEnv} from './helpers/registry-fixtures.js'
import {ForgeService} from '../src/forge/service.js'
import {generateForgeModule, parseForgeDraftInput, validateGeneratedModule} from '../src/forge/codegen.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

const FACE_SPEC = {
  version: 2,
  steps: [{op: 'saturation', value: 0.1}],
  tracking: {
    face: {landmarks: true, blendshapes: ['mouthOpen', 'eyeBlinkLeft']},
    anchors: [{id: 'glasses', attach: 'face', model: 'https://cdn.example.com/glasses.glb', sizeBytes: 1_200_000, scale: 1}],
    triggers: [{id: 'mouth-pop', blendshape: 'mouthOpen', threshold: 0.6, anchorId: 'glasses', mode: 'toggle'}],
  },
}

// P9 Stage 2 (migration 166): registry v2 — spec_version + capabilities
// on greenfield_effects, capability filtering in the browser API, Forge
// validation of the tracking section and 3D asset rules, and the spec
// v1 regression (the seeded Stage 1 pack is untouched).
describeIfDb('P9 effects (Stage 2 AR)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let root: string
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const adminHandle = `p9s2admin${suffix}`.slice(0, 20)
  const ownerId = `p9s2-owner-${suffix}`
  const adminId = `p9s2-admin-${suffix}`
  const moduleId = `digital.modula.effects-stage2-${suffix}`

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'modula-effects-stage2-'))
    configureRegistryTestEnv(databaseUrl!, '4052')
    process.env.MODULA_PUBLIC_WEB_URL = 'https://modula.digital'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = root
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    const config = loadConfig()
    const created = await createServer(config)
    app = created.app
    db = created.db
    await app.ready()
    const now = new Date()
    for (const [accountId, handle] of [[ownerId, `p9s2owner${suffix}`.slice(0, 20)], [adminId, adminHandle]] as const) {
      await db
        .insertInto('greenfield_accounts')
        .values({account_id: accountId, primary_handle: handle, status: 'active', created_at: now, updated_at: now} as never)
        .execute()
    }
  }, 180_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    if (root) await rm(root, {recursive: true, force: true})
  })

  it('applies migration 166 and backfills the seeded pack as spec v1 with no capabilities', async () => {
    const version = await db.selectFrom('schema_metadata').select('value').where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('182')
    for (const column of ['spec_version', 'capabilities']) {
      const exists = await sql<{exists: boolean}>`SELECT COUNT(*) > 0 AS exists FROM information_schema.columns WHERE table_name = 'greenfield_effects' AND column_name = ${column}`.execute(db)
      expect(exists.rows[0]?.exists).toBe(true)
    }
    const rows = await db.selectFrom('greenfield_effects').select(['spec_version', 'capabilities']).where('source', '=', 'modula').execute()
    expect(rows).toHaveLength(12)
    for (const row of rows) {
      expect(row.spec_version).toBe(1)
      expect(row.capabilities).toEqual([])
    }
  })

  it('serves the seeded pack unchanged over HTTP with v2 fields present (v1 regression)', async () => {
    const listed = await app.inject({method: 'GET', url: '/v1/effects?limit=50'})
    expect(listed.statusCode).toBe(200)
    const items = listed.json().data.items as Array<{slug: string; spec: unknown; specVersion: number; capabilities: string[]}>
    expect(items).toHaveLength(12)
    for (const item of items) {
      expect(item.specVersion).toBe(1)
      expect(item.capabilities).toEqual([])
      expect(validateEffectSpec(item.spec)).toEqual([])
    }
    const faceOnly = await app.inject({method: 'GET', url: '/v1/effects?capability=face'})
    expect(faceOnly.statusCode).toBe(200)
    expect(faceOnly.json().data.items).toHaveLength(0)
    const bad = await app.inject({method: 'GET', url: '/v1/effects?capability=hands'})
    expect(bad.statusCode).toBe(400)
  })

  it('validates spec v2 definitions and derives capabilities (service gate)', () => {
    const validated = validateEffectDefinition({
      effectId: 'ar-glasses',
      title: 'AR Glasses',
      description: 'Glasses anchored to the face, toggled by opening your mouth.',
      category: 'fun',
      spec: FACE_SPEC,
    })
    expect(validated.specVersion).toBe(2)
    expect(validated.capabilities).toEqual(['face'])
    expect(validated.kind).toBe('filter')
  })

  it('rejects oversized, scripted and externally-referencing models and non-https assets', () => {
    const oversized = structuredClone(FACE_SPEC) as any
    oversized.tracking.anchors[0].sizeBytes = 5 * 1024 * 1024 + 1
    expect(() => validateEffectDefinition({effectId: 'ar-big', title: 'Big', description: 'Too big.', category: 'fun', spec: oversized})).toThrow(/per-asset cap/)
    const http = structuredClone(FACE_SPEC) as any
    http.tracking.anchors[0].model = 'http://cdn.example.com/glasses.glb'
    expect(() => validateEffectDefinition({effectId: 'ar-http', title: 'Http', description: 'Not https.', category: 'fun', spec: http})).toThrow(/https/)
    // Real bytes: a GLB whose JSON chunk references an external texture.
    const json = new TextEncoder().encode(JSON.stringify({asset: {version: '2.0'}, images: [{uri: 'https://evil.example.com/t.png'}]}))
    const padded = Math.ceil(json.length / 4) * 4
    const bytes = new Uint8Array(20 + padded)
    const view = new DataView(bytes.buffer)
    bytes.set([0x67, 0x6c, 0x54, 0x46], 0)
    view.setUint32(4, 2, true)
    view.setUint32(8, bytes.length, true)
    view.setUint32(12, padded, true)
    bytes.set([0x4a, 0x53, 0x4f, 0x4e], 16)
    bytes.set(json, 20)
    for (let i = 20 + json.length; i < 20 + padded; i += 1) bytes[i] = 0x20
    expect(validateGlbAsset(bytes).join(' ')).toMatch(/self-contained/)
  })

  it('round-trips a tracking effect through Forge codegen unchanged', () => {
    const input = parseForgeDraftInput({
      moduleId,
      version: '1.0.0',
      name: 'Stage 2 Effects Test',
      description: 'A module carrying one AR effect.',
      permissions: [],
      effects: [{
        effectId: 'ar-glasses',
        title: 'AR Glasses',
        description: 'Glasses anchored to the face, toggled by opening your mouth.',
        category: 'fun',
        spec: FACE_SPEC,
      }],
    })
    const generated = generateForgeModule(input)
    expect(generated.manifest.contributions?.effects?.[0]?.spec).toEqual(FACE_SPEC)
    const validation = validateGeneratedModule(input, generated)
    expect(validation.passed).toBe(true)
    expect(validation.checks.flatMap(check => check.failures)).toEqual([])
  })

  it('lists the approved Forge AR effect with capabilities and filters by capability', async () => {
    const forge = new ForgeService(db, loadConfig())
    const effects = new EffectsService(db, loadConfig())
    const created = await forge.createDraft(ownerId, {
      moduleId,
      version: '1.0.0',
      name: 'Stage 2 Effects Test',
      description: 'A module carrying one AR effect.',
      permissions: [],
      effects: [{
        effectId: 'ar-glasses',
        title: 'AR Glasses',
        description: 'Glasses anchored to the face, toggled by opening your mouth.',
        category: 'fun',
        spec: FACE_SPEC,
      }],
    })
    const draftId = created.draft.draftId as string
    await forge.generate(ownerId, draftId)
    const validated = await forge.validate(ownerId, draftId)
    expect(validated.validation?.passed).toBe(true)
    await forge.submitForReview(ownerId, draftId)
    const approved = await forge.approve(adminId, draftId, 'Reviewed: data only, model previewed, face-data rule applies.')
    expect(approved.status).toBe('approved')

    const row = await effects.getEffectRow('ar-glasses')
    expect(row).toMatchObject({spec_version: 2, capabilities: ['face'], source: 'forge'})

    const faceList = await effects.listEffects({capability: 'face'})
    expect(faceList.items.map(item => item.slug)).toEqual(['ar-glasses'])
    expect(faceList.items[0]).toMatchObject({specVersion: 2, capabilities: ['face']})
    expect((faceList.items[0]?.spec as typeof FACE_SPEC).tracking?.anchors?.[0]?.id).toBe('glasses')
    expect((await effects.listEffects({capability: 'world'})).items).toHaveLength(0)
    expect((await effects.listEffects({capability: 'segmentation'})).items).toHaveLength(0)
    await expect(effects.listEffects({capability: 'hands'})).rejects.toMatchObject({code: 'VALIDATION_FAILED'})

    const overHttp = await app.inject({method: 'GET', url: '/v1/effects?capability=face'})
    expect(overHttp.statusCode).toBe(200)
    expect(overHttp.json().data.items.map((item: {slug: string}) => item.slug)).toEqual(['ar-glasses'])
    // The unfiltered browser still shows the whole registry: 12 seeded + 1 AR.
    const all = await app.inject({method: 'GET', url: '/v1/effects?limit=50'})
    expect(all.json().data.items).toHaveLength(13)
  })
})
