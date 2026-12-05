import {randomUUID} from 'node:crypto'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {
  validateGreenfieldModuleManifest,
  type GreenfieldModuleManifest,
} from '@modula/greenfield-module-manifest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {loadConfig} from '../src/config/env.js'
import {configureRegistryTestEnv} from './helpers/registry-fixtures.js'
import {ForgeService} from '../src/forge/service.js'
import {generateForgeModule, parseForgeDraftInput, validateGeneratedModule} from '../src/forge/codegen.js'
import {EffectsService} from '../src/domains/effects/service.js'
import {GreenfieldModuleReleaseService} from '../src/modules/release-service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

// P9 Stage 1, Forge side: an effect declared in a Forge draft is validated
// by the shared spec validator, emitted as a contributions.effects group,
// stored as contribution_type 'effect' on release import, and copied into
// the effect browser when the draft is APPROVED through the Builder
// Programme review flow. Editing an approved draft withdraws it again.
describeIfDb('P9 effects through Forge', () => {
  let db: ModulaDb
  let forge: ForgeService
  let effects: EffectsService
  const suffix = randomUUID().replaceAll('-', '').slice(0, 8)
  const ownerId = `p9-forge-owner-${suffix}`
  const adminId = `p9-forge-admin-${suffix}`
  const adminHandle = `p9forgeadmin${suffix}`.slice(0, 20)
  const moduleId = `digital.modula.effects-test-${suffix}`

  const effectEntry = (overrides: Record<string, unknown> = {}) => ({
    effectId: 'test-glow',
    title: 'Test Glow',
    description: 'A warm test glow for the Forge flow.',
    category: 'colour',
    spec: {version: 1, steps: [{op: 'temperature', value: 0.3}, {op: 'saturation', value: 0.1}]},
    ...overrides,
  })

  const draftBody = (overrides: Record<string, unknown> = {}) => ({
    moduleId,
    version: '1.0.0',
    name: 'Effects Test',
    description: 'A module carrying one test effect.',
    permissions: [],
    effects: [effectEntry()],
    ...overrides,
  })

  beforeAll(async () => {
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    configureRegistryTestEnv(databaseUrl!)
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    const config = loadConfig()
    forge = new ForgeService(db, config)
    effects = new EffectsService(db, config)
    const now = new Date()
    for (const [accountId, handle] of [[ownerId, `p9forgeowner${suffix}`.slice(0, 20)], [adminId, adminHandle]] as const) {
      await db
        .insertInto('greenfield_accounts')
        .values({account_id: accountId, primary_handle: handle, status: 'active', created_at: now, updated_at: now})
        .execute()
    }
  }, 180_000)

  afterAll(async () => {
    await db?.destroy()
  })

  async function driveDraftToApproved(draftId: string) {
    const generated = await forge.generate(ownerId, draftId)
    expect(generated.status).toBe('generated')
    const validated = await forge.validate(ownerId, draftId)
    expect(validated.validation?.passed).toBe(true)
    const submitted = await forge.submitForReview(ownerId, draftId)
    expect(submitted.status).toBe('in_review')
    const approved = await forge.approve(adminId, draftId, 'Looks safe: data only, no code.')
    expect(approved.status).toBe('approved')
    return approved
  }

  it('validates, generates and round-trips effects through codegen', () => {
    const input = parseForgeDraftInput(draftBody())
    expect(input.effects).toHaveLength(1)
    expect(input.effects?.[0]?.effectId).toBe('test-glow')
    const generated = generateForgeModule(input)
    expect(generated.manifest.contributions?.effects).toHaveLength(1)
    expect(generated.manifest.contributions?.effects?.[0]).toMatchObject({
      id: `${moduleId}.effect.test-glow`,
      effectId: 'test-glow',
      category: 'colour',
    })
    expect(validateGreenfieldModuleManifest(generated.manifest as unknown as GreenfieldModuleManifest).issues).toEqual([])
    const validation = validateGeneratedModule(input, generated)
    expect(validation.passed).toBe(true)
    expect(validation.checks.flatMap(check => check.failures)).toEqual([])
  })

  it('refuses bad effect specs at parse time (strict gate)', () => {
    expect(() => parseForgeDraftInput(draftBody({effects: [effectEntry({effectId: 'Bad Slug'})]}))).toThrow(/effectId/)
    expect(() =>
      parseForgeDraftInput(draftBody({effects: [effectEntry({spec: {version: 1, steps: [{op: 'explode', value: 1}]}})]})),
    ).toThrow(/unknown effect op/)
    expect(() =>
      parseForgeDraftInput(draftBody({effects: [effectEntry({spec: {version: 1, steps: [{op: 'temperature', value: 5}]}})]})),
    ).toThrow(/1\.\.1|must be a finite number in -1\.\.1/)
    expect(() =>
      parseForgeDraftInput(draftBody({effects: [effectEntry({spec: {version: 1, steps: [{op: 'lut', assetUrl: 'http://example.com/lut.png'}]}})]})),
    ).toThrow(/https/)
    expect(() =>
      parseForgeDraftInput(draftBody({effects: [effectEntry(), effectEntry({title: 'Second'})]})),
    ).toThrow(/Duplicate effectId/)
    expect(() =>
      parseForgeDraftInput(draftBody({effects: [effectEntry({category: 'neon'})]})),
    ).toThrow(/category/)
  })

  it('imports an effects-bearing manifest as contribution_type effect', async () => {
    const input = parseForgeDraftInput(draftBody({version: '1.0.1'}))
    const generated = generateForgeModule(input)
    const releases = new GreenfieldModuleReleaseService(db)
    // The generated manifest carries an extensionProduct section, which
    // would demand immutable release evidence at import; strip it like
    // the newsroom fixture does (no extensionProduct, no evidence needed)
    // — this test proves the effect contribution import, not the evidence path.
    const manifest = structuredClone(generated.manifest) as unknown as Record<string, unknown>
    delete manifest.extensionProduct
    const imported = await releases.importPendingReview(manifest as unknown as GreenfieldModuleManifest)
    expect(imported.releaseId).toBe(`module-release:${moduleId}:1.0.1`)
    const contributions = await db
      .selectFrom('greenfield_module_contributions')
      .select(['contribution_type', 'contribution_key', 'manifest'])
      .where('release_id', '=', imported.releaseId)
      .where('contribution_type', '=', 'effect')
      .execute()
    expect(contributions).toHaveLength(1)
    expect(contributions[0]?.contribution_key).toBe(`${moduleId}.effect.test-glow`)
    expect((contributions[0]?.manifest as {category?: string}).category).toBe('colour')
  })

  it('lists the effect in the browser on approval, with an audit row', async () => {
    const created = await forge.createDraft(ownerId, draftBody({version: '1.0.2'}))
    const draftId = created.draft.draftId as string
    const approved = await driveDraftToApproved(draftId)
    const listed = await effects.listEffects({q: 'Test Glow'})
    expect(listed.items.map(item => item.slug)).toEqual(['test-glow'])
    const row = listed.items[0]!
    expect(row).toMatchObject({source: 'forge', sourceModuleId: moduleId, status: 'approved'})
    expect(row.spec).toEqual({version: 1, steps: [{op: 'temperature', value: 0.3}, {op: 'saturation', value: 0.1}]})
    const audit = await db
      .selectFrom('greenfield_effect_reviews')
      .select(['decision', 'reviewer_account_id', 'package_sha256'])
      .where('effect_id', '=', row.effectId)
      .execute()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({decision: 'approved', reviewer_account_id: adminId})
    expect(audit[0]?.package_sha256).toBe(approved.packageSha256)
    // The approval bound the reviewed package hash: a re-generated draft
    // with a different spec needs a fresh review to re-list.
    const detail = await effects.getEffect('test-glow')
    expect(detail.slug).toBe('test-glow')
  })

  it('refuses a slug already claimed by another module', async () => {
    const otherModule = `digital.modula.effects-test2-${suffix}`
    const created = await forge.createDraft(ownerId, draftBody({moduleId: otherModule, version: '1.0.0'}))
    const draftId = created.draft.draftId as string
    await forge.generate(ownerId, draftId)
    await forge.validate(ownerId, draftId)
    await forge.submitForReview(ownerId, draftId)
    await expect(forge.approve(adminId, draftId, 'ok')).rejects.toMatchObject({code: 'CONFLICT'})
    // The first module's effect is still the listed one.
    const listed = await effects.listEffects({q: 'Test Glow'})
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]?.sourceModuleId).toBe(moduleId)
    const check = await sql<{definition: string}>`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'greenfield_module_contributions_contribution_type_check'`.execute(db)
    expect(check.rows[0]?.definition).toContain("'effect'")
  })

  it('withdraws the effect when the approved draft is edited', async () => {
    const created = await forge.createDraft(ownerId, draftBody({version: '1.0.3'}))
    const draftId = created.draft.draftId as string
    await driveDraftToApproved(draftId)
    expect((await effects.listEffects({q: 'Test Glow'})).items).toHaveLength(1)
    const patched = await forge.patchDraft(ownerId, draftId, {description: 'Edited after approval.'})
    expect(patched.status).toBe('draft')
    expect((await effects.listEffects({q: 'Test Glow'})).items).toHaveLength(0)
    const row = await effects.getEffectRow('test-glow')
    expect(row?.status).toBe('withdrawn')
  })

  it('withdraws dropped effects when a new version no longer declares them', async () => {
    // The listing follows the newest approved version: a new version is
    // a new draft, so withdrawal must be scoped by module, not draft.
    const v4 = await forge.createDraft(ownerId, draftBody({version: '1.0.4'}))
    await driveDraftToApproved(v4.draft.draftId as string)
    expect((await effects.listEffects({q: 'Test Glow'})).items).toHaveLength(1)
    // v1.0.5 swaps the effect: the old slug leaves the listing.
    const v5 = await forge.createDraft(
      ownerId,
      draftBody({
        version: '1.0.5',
        effects: [effectEntry({effectId: 'test-ember', title: 'Test Ember', description: 'A warm ember effect for the Forge flow.'})],
      }),
    )
    await driveDraftToApproved(v5.draft.draftId as string)
    expect((await effects.listEffects({q: 'Test Glow'})).items).toHaveLength(0)
    expect((await effects.listEffects({q: 'Test Ember'})).items).toHaveLength(1)
    expect((await effects.getEffectRow('test-glow'))?.status).toBe('withdrawn')
    // v1.0.6 declares no effects at all: the remaining row is withdrawn too.
    const v6 = await forge.createDraft(ownerId, draftBody({version: '1.0.6', effects: []}))
    await driveDraftToApproved(v6.draft.draftId as string)
    expect((await effects.listEffects({q: 'Test Ember'})).items).toHaveLength(0)
    expect((await effects.getEffectRow('test-ember'))?.status).toBe('withdrawn')
  })
})
