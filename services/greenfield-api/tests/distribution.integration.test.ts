import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createDb, type ModulaDb} from '../src/database/client.js'
import {migrateUp} from '../src/database/migrate.js'
import {DistributionService} from '../src/domains/distribution/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describeIfDb('distribution: public identity + identity-card embed (migration 187 provisional)', () => {
  let db: ModulaDb
  let service: DistributionService
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const actorId = `dist-actor-${suffix}`
  const handle = `dist${suffix}`.slice(0, 24)

  beforeAll(async () => {
    await migrateUp(databaseUrl!)
    db = createDb(databaseUrl!)
    service = new DistributionService(db)
    const now = new Date()
    await db.insertInto('actors').values({id: actorId, account_id: null, kind: 'organisation', created_at: now, updated_at: now, deleted_at: null, version: 1}).execute()
    await db.insertInto('profiles').values({
      id: `dist-profile-${suffix}`, actor_id: actorId, handle, display_name: 'Dist Bakery', kind: 'organisation', bio: 'Bread',
      avatar_url: null, cover_url: null, cover_colour: null, pronouns: null,
      location_label: 'Private address', location_visibility: 'private',
      website_label: null, website_url: null, website_domain: null, website_visibility: null,
      focus_status_id: 'available', focus_status_label: 'Available', focus_status_message: 'secret focus',
      focus_status_updated_at: now, visibility: 'public', module_count: 0,
      featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    }).execute()
  })

  afterAll(async () => {
    await db?.deleteFrom('profiles').where('actor_id', '=', actorId).execute()
    await db?.deleteFrom('actors').where('id', '=', actorId).execute()
    await db?.destroy()
  })

  it('public but not indexed by default; opt-in joins the sitemap', async () => {
    const identity = await service.publicIdentityByHandle(handle.toUpperCase())
    expect(identity).toMatchObject({handle, indexingOptIn: false, locationLabel: null})
    expect(JSON.stringify(identity)).not.toContain('secret focus')
    expect((await service.sitemapEntries()).map(e => e.handle)).not.toContain(handle)
    await service.setIndexingOptIn(actorId, true)
    expect((await service.sitemapEntries()).map(e => e.handle)).toContain(handle)
  })

  it('embed token is origin-bound, revocable, and dies when the identity goes private', async () => {
    const embed = await service.createEmbed(actorId, ['https://bakery.example'], 30)
    expect(await service.resolveEmbed(embed.token, 'https://bakery.example')).not.toBeNull()
    expect(await service.resolveEmbed(embed.token, 'https://evil.example')).toBeNull()
    expect(await service.resolveEmbed(embed.token, null)).toBeNull()
    const stored = await db.selectFrom('greenfield_identity_embed_tokens').selectAll().where('id', '=', embed.id).executeTakeFirstOrThrow()
    expect(JSON.stringify(stored)).not.toContain(embed.token)
    await db.updateTable('profiles').set({visibility: 'private'}).where('actor_id', '=', actorId).execute()
    expect(await service.resolveEmbed(embed.token, 'https://bakery.example')).toBeNull()
    expect(await service.publicIdentityByHandle(handle)).toBeNull()
    expect((await service.sitemapEntries()).map(e => e.handle)).not.toContain(handle)
    await db.updateTable('profiles').set({visibility: 'public'}).where('actor_id', '=', actorId).execute()
    await service.revokeEmbed(actorId, embed.id)
    expect(await service.resolveEmbed(embed.token, 'https://bakery.example')).toBeNull()
  })
})
