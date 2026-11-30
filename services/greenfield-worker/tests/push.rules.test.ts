import {randomBytes, randomUUID} from 'node:crypto'
import {afterAll, afterEach, beforeAll, describe, expect, it} from 'vitest'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {NO_PROFILE_PICTURE_RULE, resolveRuleConfig, runRulesPass} from '../src/push/rules.js'

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

type User = {accountId: string; actorId: string; handle: string}

describeLive('notification rules sweep (live Postgres)', () => {
  let db: ModulaWorkerDb
  const seeded: User[] = []

  async function seedUser(options: {avatar?: string | null; testAccount?: boolean; status?: string} = {}): Promise<User> {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 20)
    const user: User = {accountId: `rule-acct-${suffix}`, actorId: `rule-actor-${suffix}`, handle: `rule${suffix}`.slice(0, 24)}
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({
      account_id: user.accountId, primary_handle: user.handle, status: options.status ?? 'active',
      is_test_account: options.testAccount ?? false, created_at: now, updated_at: now,
    } as any).execute()
    await db.insertInto('actors').values({id: user.actorId, account_id: user.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
    await db.insertInto('profiles').values({
      id: `rule-profile-${suffix}`, actor_id: user.actorId, handle: user.handle, display_name: user.handle, kind: 'person', bio: '',
      avatar_url: options.avatar ?? null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available',
      focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', module_count: 0,
      featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as any).execute()
    seeded.push(user)
    return user
  }

  async function seedSecondActor(user: User, options: {avatar?: string | null} = {}): Promise<string> {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 20)
    const actorId = `rule-actor2-${suffix}`
    const secondHandle = `rule2${suffix}`.slice(0, 24)
    const now = new Date(Date.now() + 1000)
    await db.insertInto('actors').values({id: actorId, account_id: user.accountId, kind: 'person', created_at: now, updated_at: now, deleted_at: null, version: 1} as any).execute()
    await db.insertInto('profiles').values({
      id: `rule-profile2-${suffix}`, actor_id: actorId, handle: secondHandle, display_name: user.handle, kind: 'person', bio: '',
      avatar_url: options.avatar ?? null, cover_url: null, cover_colour: null, pronouns: null, location_label: null, location_visibility: null,
      website_label: null, website_url: null, website_domain: null, website_visibility: null, focus_status_id: 'available',
      focus_status_label: 'Available', focus_status_message: '', focus_status_updated_at: now, visibility: 'public', module_count: 0,
      featured_module_ids: [], identity_claims: [], joined_at: now, created_at: now, updated_at: now, deleted_at: null, version: 1,
    } as any).execute()
    return actorId
  }

  async function seedApns(user: User) {
    await db.insertInto('push_device_tokens').values({
      id: randomUUID(), account_id: user.accountId, actor_id: user.actorId, token: randomBytes(32).toString('hex'), platform: 'ios', environment: 'development',
      bundle_id: 'digital.modula.app.native', created_at: new Date(), updated_at: new Date(), last_seen_at: new Date(),
    } as any).execute()
  }

  async function seedWeb(user: User) {
    await db.insertInto('web_push_subscriptions').values({
      id: randomUUID(), account_id: user.accountId, actor_id: user.actorId,
      endpoint: `https://example.com/push/${randomUUID()}`,
      p256dh: Buffer.alloc(65).toString('base64url'), auth: Buffer.alloc(16).toString('base64url'),
      created_at: new Date(), updated_at: new Date(),
    } as any).execute()
  }

  async function seedPrefs(user: User, pushEnabled: boolean) {
    await db.insertInto('push_notification_preferences').values({actor_id: user.actorId, push_enabled: pushEnabled} as any).execute()
  }

  async function firesFor(actorId: string) {
    return db.selectFrom('notification_rule_fires').selectAll().where('actor_id', '=', actorId).orderBy('fired_at', 'asc').execute()
  }

  async function deliveriesFor(actorId: string) {
    return db.selectFrom('push_deliveries').selectAll().where('recipient_actor_id', '=', actorId).execute()
  }

  async function cleanupUser(user: User) {
    await db.deleteFrom('notification_rule_fires').where('actor_id', '=', user.actorId).execute().catch(() => {})
    await db.deleteFrom('push_deliveries').where('recipient_actor_id', '=', user.actorId).execute().catch(() => {})
    await db.deleteFrom('push_device_tokens').where('actor_id', '=', user.actorId).execute().catch(() => {})
    await db.deleteFrom('web_push_subscriptions').where('actor_id', '=', user.actorId).execute().catch(() => {})
    await db.deleteFrom('push_notification_preferences').where('actor_id', '=', user.actorId).execute().catch(() => {})
    await db.deleteFrom('profiles').where('actor_id', '=', user.actorId).execute().catch(() => {})
    await db.deleteFrom('actors').where('account_id', '=', user.accountId).execute().catch(() => {})
    await db.deleteFrom('greenfield_accounts').where('account_id', '=', user.accountId).execute().catch(() => {})
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
  })

  afterEach(async () => {
    for (const user of seeded.splice(0)) await cleanupUser(user)
    await db.updateTable('notification_rules').set({enabled: true, config: JSON.stringify({cooldownDays: 7, maxFires: 3})} as any).where('key', '=', 'no_profile_picture').execute()
  })

  afterAll(async () => {
    if (db) await db.destroy()
  })

  it('fires once for a null avatar with an APNs token', async () => {
    const user = await seedUser()
    await seedApns(user)
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(1)
    const fires = await firesFor(user.actorId)
    expect(fires).toHaveLength(1)
    expect(fires[0]).toMatchObject({rule_key: 'no_profile_picture', account_id: user.accountId, channel: 'apns', title: 'Add a profile picture', deep_link: `modula://profile/${user.handle}`})
    const deliveries = await deliveriesFor(user.actorId)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({category: 'system', thread_id: 'notification-rule:no_profile_picture', status: 'queued'})
    expect((deliveries[0]!.data as any).source).toBe('notification-rule')
    expect((deliveries[0]!.data as any).fireId).toBe(fires[0]!.id)
  })

  it('does not fire when the avatar is set, fires when it is blank', async () => {
    const withAvatar = await seedUser({avatar: 'https://cdn.example.com/a.png'})
    await seedApns(withAvatar)
    const blank = await seedUser({avatar: '   '})
    await seedApns(blank)
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(1)
    expect(await firesFor(withAvatar.actorId)).toHaveLength(0)
    expect(await firesFor(blank.actorId)).toHaveLength(1)
  })

  it('respects the 7-day cooldown, then fires again once it lapses', async () => {
    const user = await seedUser()
    await seedApns(user)
    expect((await runRulesPass(db)).enqueued).toBe(1)
    const second = await runRulesPass(db)
    expect(second.enqueued).toBe(0)
    expect(second.skipped.cooldown).toBe(1)
    expect(await firesFor(user.actorId)).toHaveLength(1)
    await db.updateTable('notification_rule_fires').set({fired_at: new Date(Date.now() - 8 * 24 * 60 * 60_000)} as any).where('actor_id', '=', user.actorId).execute()
    expect((await runRulesPass(db)).enqueued).toBe(1)
    expect(await firesFor(user.actorId)).toHaveLength(2)
  })

  it('stops after 3 fires for one account', async () => {
    const user = await seedUser()
    await seedApns(user)
    const now = Date.now()
    for (let i = 0; i < 3; i++) {
      await db.insertInto('notification_rule_fires').values({
        id: randomUUID(), rule_key: 'no_profile_picture', account_id: user.accountId, actor_id: user.actorId,
        channel: 'apns', title: 'Add a profile picture', body: 'x', deep_link: `modula://profile/${user.handle}`,
        delivery_id: randomUUID(), fired_at: new Date(now - (30 - i * 10) * 24 * 60 * 60_000),
      } as any).execute()
    }
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(0)
    expect(result.skipped.maxFires).toBe(1)
    expect(await firesFor(user.actorId)).toHaveLength(3)
  })

  it('stops once the avatar is set after a fire', async () => {
    const user = await seedUser()
    await seedApns(user)
    expect((await runRulesPass(db)).enqueued).toBe(1)
    await db.updateTable('profiles').set({avatar_url: 'https://cdn.example.com/a.png'} as any).where('actor_id', '=', user.actorId).execute()
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(0)
    expect(await firesFor(user.actorId)).toHaveLength(1)
  })

  it('never fires for an opted-out account, and writes no audit row', async () => {
    const user = await seedUser()
    await seedApns(user)
    await seedPrefs(user, false)
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(0)
    expect(result.skipped.optedOut).toBe(1)
    expect(await firesFor(user.actorId)).toHaveLength(0)
    expect(await deliveriesFor(user.actorId)).toHaveLength(0)
  })

  it('never fires with no active token, and writes no audit row', async () => {
    const user = await seedUser()
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(0)
    expect(result.skipped.noToken).toBe(1)
    expect(await firesFor(user.actorId)).toHaveLength(0)
    expect(await deliveriesFor(user.actorId)).toHaveLength(0)
  })

  it('records web-only and both-channel fires', async () => {
    const webOnly = await seedUser()
    await seedWeb(webOnly)
    const both = await seedUser()
    await seedApns(both)
    await seedWeb(both)
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(2)
    expect((await firesFor(webOnly.actorId))[0]!.channel).toBe('web')
    expect((await firesFor(both.actorId))[0]!.channel).toBe('both')
  })

  it('skips the whole rule while disabled', async () => {
    const user = await seedUser()
    await seedApns(user)
    await db.updateTable('notification_rules').set({enabled: false} as any).where('key', '=', 'no_profile_picture').execute()
    const result = await runRulesPass(db)
    expect(result.rulesChecked).toBe(0)
    expect(result.enqueued).toBe(0)
    expect(await firesFor(user.actorId)).toHaveLength(0)
  })

  it('never fires for test accounts, suspended accounts, or deleted profiles', async () => {
    const testAccount = await seedUser({testAccount: true})
    await seedApns(testAccount)
    const suspended = await seedUser({status: 'suspended'})
    await seedApns(suspended)
    const deleted = await seedUser()
    await seedApns(deleted)
    await db.updateTable('profiles').set({deleted_at: new Date()} as any).where('actor_id', '=', deleted.actorId).execute()
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(0)
    expect(result.candidates).toBe(0)
  })

  it('fires only for the primary actor of an account', async () => {
    const user = await seedUser()
    await seedApns(user)
    const secondActorId = await seedSecondActor(user)
    const result = await runRulesPass(db)
    expect(result.enqueued).toBe(1)
    expect(await firesFor(user.actorId)).toHaveLength(1)
    expect(await firesFor(secondActorId)).toHaveLength(0)
  })

  it('uses config copy overrides from the rule row', async () => {
    const user = await seedUser()
    await seedApns(user)
    await db.updateTable('notification_rules').set({config: JSON.stringify({cooldownDays: 7, maxFires: 3, title: 'Custom title'})} as any).where('key', '=', 'no_profile_picture').execute()
    expect((await runRulesPass(db)).enqueued).toBe(1)
    expect((await firesFor(user.actorId))[0]!.title).toBe('Custom title')
  })

  it('resolveRuleConfig falls back to defaults for bad stored values', () => {
    expect(resolveRuleConfig(NO_PROFILE_PICTURE_RULE, null)).toEqual({cooldownDays: 7, maxFires: 3})
    expect(resolveRuleConfig(NO_PROFILE_PICTURE_RULE, {cooldownDays: 0, maxFires: 500, title: '  '})).toEqual({cooldownDays: 7, maxFires: 3})
    expect(resolveRuleConfig(NO_PROFILE_PICTURE_RULE, {cooldownDays: 30, maxFires: 2, deepLink: 'modula://settings'})).toEqual({
      cooldownDays: 30, maxFires: 2, deepLink: 'modula://settings',
    })
  })
})
