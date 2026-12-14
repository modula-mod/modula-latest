import {rm} from 'node:fs/promises'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

/**
 * Handles v1 + namespace fixes (migration 181; design 2026-12-11
 * Part 1.6 findings, Part 2.8 slices A+B) on disposable Postgres:
 * the whole namespace in one resolver, locked claim paths, primary-only
 * change, released hold, step-up + cooldown, truthful signed-in check,
 * rarity only when available, watchlist cap/idempotency/privacy, and
 * durable rate limits. No price, listing or owner field anywhere.
 */
describeIfDb('Handles v1 + namespace (migration 181)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let suffix = ''
  const mediaRoot = `/tmp/modula-handles-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4042'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4042'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_MEDIA_ROOT = mediaRoot
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  const h = (name: string) => `${name}${suffix}`.slice(0, 28)

  it('one namespace: page and bot handles are claimed everywhere, a bot cannot be admin', async () => {
    const owner = await createVerifiedUser(h('ha'), 'Handle A')
    const other = await createVerifiedUser(h('hb'), 'Handle B')
    const pageHandle = h('page')
    const botHandle = h('bot')
    const page = await authed(owner.accessToken, 'POST', '/v1/me/identities',
      {kind: 'organisation', handle: pageHandle, displayName: 'A Page'})
    expect(page.statusCode, page.body).toBe(201)
    const bot = await authed(owner.accessToken, 'POST', '/v1/bots', {handle: botHandle, displayName: 'A Bot'})
    expect(bot.statusCode, bot.body).toBe(201)

    for (const taken of [pageHandle, botHandle, owner.handle]) {
      const check = await authed(other.accessToken, 'POST', '/v1/handles/check', {handle: taken})
      expect(check.statusCode, check.body).toBe(200)
      const data = check.json().data
      expect(data).toMatchObject({handle: taken, status: 'claimed', rarity: null, watching: false})
      // No owner identity, no kind, no since-when, no money.
      expect(Object.keys(data).sort()).toEqual(['handle', 'rarity', 'status', 'watching'])
      const publicCheck = await app.inject({method: 'GET', url: `/v1/accounts/handles/${taken}/availability`})
      expect(publicCheck.json().data).toEqual({handle: taken, available: false, reason: 'unavailable'})
    }

    // Claiming a page/bot handle is a clean conflict, never a 500.
    const stealPage = await authed(other.accessToken, 'POST', '/v1/accounts/me/handle', {handle: pageHandle})
    expect(stealPage.statusCode, stealPage.body).toBe(409)
    const stealBot = await authed(other.accessToken, 'POST', '/v1/me/identities',
      {kind: 'team', handle: botHandle, displayName: 'Steal'})
    expect(stealBot.statusCode, stealBot.body).toBe(409)
    const adminBot = await authed(owner.accessToken, 'POST', '/v1/bots', {handle: 'admin', displayName: 'Admin'})
    expect(adminBot.statusCode, adminBot.body).toBe(409)
    const underscoreBot = await authed(owner.accessToken, 'POST', '/v1/bots', {handle: '_sneaky_', displayName: 'Sneaky'})
    expect(underscoreBot.statusCode).toBe(400)

    // Registration cannot take a page handle either.
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email: `${h('reg')}@example.com`, password: 'secure-pass-word-1', handle: pageHandle,
        displayName: 'Late', acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(409)
  })

  it('statuses are truthful: invalid codes, blocked generic, reserved, current, available with rarity', async () => {
    const user = await createVerifiedUser(h('hc'), 'Handle C')
    const check = async (handle: string) => {
      const res = await authed(user.accessToken, 'POST', '/v1/handles/check', {handle})
      expect(res.statusCode, res.body).toBe(200)
      return res.json().data
    }
    expect(await check('ab')).toMatchObject({status: 'invalid', reasonCode: 'too_short', rarity: null})
    expect(await check('nova!')).toMatchObject({status: 'invalid', reasonCode: 'bad_characters'})
    expect(await check('modula.support')).toMatchObject({status: 'blocked', reasonCode: 'not_allowed', rarity: null})
    expect(await check('m0dula')).toMatchObject({status: 'blocked', reasonCode: 'not_allowed'})
    expect(await check('moliboo')).toMatchObject({status: 'reserved', reasonCode: 'system', rarity: null})
    expect(await check('admin')).toMatchObject({status: 'reserved', reasonCode: 'system'})
    expect(await check(user.handle)).toMatchObject({status: 'claimed', isCurrent: true, rarity: null})
    const free = await check(h('free'))
    expect(free.status).toBe('available')
    expect(free.rarity.rarityVersion).toBe(1)
    expect(free.rarity.factors.reduce((sum: number, f: any) => sum + f.points, 0)).toBe(free.rarity.score)
    // Exactly design 2.5 / native #605 pinned shape, non-null data.
    expect(Object.keys(free).sort()).toEqual(['handle', 'rarity', 'status', 'watching'])
    expect(Object.keys(free.rarity).sort()).toEqual(['factors', 'rarityVersion', 'score', 'tier'])
    // Signed-in only; oversized bodies are the schema's job.
    expect((await app.inject({method: 'POST', url: '/v1/handles/check', payload: {handle: 'nova'}})).statusCode).toBe(401)
    expect((await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: 'x'.repeat(65)})).statusCode).toBe(400)
  })

  it('change is primary-only, held for 90 days, reclaimable only by the holder, cooldown after the first', async () => {
    const user = await createVerifiedUser(h('hd'), 'Handle D')
    const other = await createVerifiedUser(h('he'), 'Handle E')
    const pageHandle = h('dpage')
    expect((await authed(user.accessToken, 'POST', '/v1/me/identities',
      {kind: 'organisation', handle: pageHandle, displayName: 'D Page'})).statusCode).toBe(201)

    // First change exempt from cooldown; the page handle is untouched
    // (the old flow failed outright here).
    const next = h('hdnew')
    const changed = await authed(user.accessToken, 'POST', '/v1/accounts/me/handle', {handle: next})
    expect(changed.statusCode, changed.body).toBe(200)
    const pageProfile = await db.selectFrom('profiles').select('handle').where('handle', '=', pageHandle).executeTakeFirst()
    expect(pageProfile?.handle).toBe(pageHandle)

    // Released handle: held, no date disclosed, not claimable by others.
    const held = await authed(other.accessToken, 'POST', '/v1/handles/check', {handle: user.handle})
    expect(held.json().data).toMatchObject({status: 'reserved', reasonCode: 'recently_released', rarity: null})
    expect(Object.keys(held.json().data)).not.toContain('holdUntil')
    expect((await authed(other.accessToken, 'POST', '/v1/accounts/me/handle', {handle: user.handle})).statusCode).toBe(409)
    // The previous holder sees it as available to reclaim.
    const own = await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: user.handle})
    expect(own.json().data.status).toBe('available')

    // Second change inside 30 days: stable cooldown refusal + date.
    const tooSoon = await authed(user.accessToken, 'POST', '/v1/accounts/me/handle', {handle: h('hdthird')})
    expect(tooSoon.statusCode, tooSoon.body).toBe(409)
    expect(tooSoon.json().error.code).toBe('HANDLE_CHANGE_COOLDOWN')
    expect(tooSoon.json().error.details.nextChangeAt).toBeTruthy()

    // Hold expired: claimable by somebody else (update, not PK trap).
    await db.updateTable('greenfield_handles').set({hold_until: new Date(Date.now() - 1000)})
      .where('handle', '=', user.handle).execute()
    const reclaimed = await authed(other.accessToken, 'POST', '/v1/accounts/me/handle', {handle: user.handle})
    expect(reclaimed.statusCode, reclaimed.body).toBe(200)
    const row = await db.selectFrom('greenfield_handles').selectAll().where('handle', '=', user.handle).executeTakeFirstOrThrow()
    expect(row).toMatchObject({account_id: other.accountId, status: 'active', hold_until: null})
  })

  it('step-up: a stale session cannot rename', async () => {
    const user = await createVerifiedUser(h('hf'), 'Handle F')
    await db.updateTable('greenfield_sessions')
      .set({recent_authentication_at: new Date(Date.now() - 60 * 60 * 1000)})
      .where('account_id', '=', user.accountId).execute()
    const res = await authed(user.accessToken, 'POST', '/v1/accounts/me/handle', {handle: h('hfnew')})
    expect(res.statusCode, res.body).toBe(401)
    expect(res.json().error.code).toBe('STEP_UP_REQUIRED')
  })

  it('profile edit step-up: a stale or missing recent auth cannot rename, with no partial update', async () => {
    const user = await createVerifiedUser(h('phs'), 'Profile Handle Step')
    const next = h('phsnew')
    const before = await db.selectFrom('profiles')
      .select(['handle', 'display_name', 'bio', 'version', 'updated_at'])
      .where('actor_id', '=', `actor-${user.accountId}`).executeTakeFirstOrThrow()

    // Missing recent authentication (the legacy-session shape) fails
    // closed, and so does a recent authentication outside the
    // 15-minute change_handle window.
    for (const recentAuthenticationAt of [null, new Date(Date.now() - 60 * 60 * 1000)]) {
      await db.updateTable('greenfield_sessions')
        .set({recent_authentication_at: recentAuthenticationAt, authentication_strength: 'medium'})
        .where('account_id', '=', user.accountId).execute()
      const refused = await authed(user.accessToken, 'PATCH', '/v1/profiles/me', {
        handle: next, displayName: 'Must Not Persist', bio: 'Must not persist either',
      })
      expect(refused.statusCode, refused.body).toBe(401)
      expect(refused.json().error.code).toBe('STEP_UP_REQUIRED')

      // No partial change: neither the handle nor the profile fields
      // travelling with it were written.
      const account = await db.selectFrom('greenfield_accounts').select('primary_handle')
        .where('account_id', '=', user.accountId).executeTakeFirstOrThrow()
      expect(account.primary_handle).toBe(user.handle)
      const profile = await db.selectFrom('profiles')
        .select(['handle', 'display_name', 'bio', 'version', 'updated_at'])
        .where('actor_id', '=', `actor-${user.accountId}`).executeTakeFirstOrThrow()
      expect(profile).toEqual(before)
      expect(await db.selectFrom('greenfield_handles').select('handle')
        .where('handle', '=', next).executeTakeFirst()).toBeUndefined()
    }

    // The session is still stale here: an ordinary edit with no handle
    // needs no step-up.
    const ordinary = await authed(user.accessToken, 'PATCH', '/v1/profiles/me', {
      displayName: 'Stale Ordinary Edit', bio: 'Ordinary bio',
    })
    expect(ordinary.statusCode, ordinary.body).toBe(200)
    expect(ordinary.json().data).toMatchObject({
      handle: user.handle, displayName: 'Stale Ordinary Edit', bio: 'Ordinary bio',
    })

    // Nor does resubmitting the current handle, including the case and
    // surrounding-whitespace variants the route already normalises away.
    const same = await authed(user.accessToken, 'PATCH', '/v1/profiles/me', {
      handle: `  ${user.handle.toUpperCase()}  `, displayName: 'Stale Same Handle',
    })
    expect(same.statusCode, same.body).toBe(200)
    expect(same.json().data).toMatchObject({handle: user.handle, displayName: 'Stale Same Handle'})
  })

  it('profile edit step-up: a recent medium authentication can rename and edit together', async () => {
    const user = await createVerifiedUser(h('phr'), 'Profile Handle Recent')
    const next = h('phrnew')
    // Exactly the change_handle policy: medium strength (not strong),
    // inside the 15-minute recent window.
    await db.updateTable('greenfield_sessions')
      .set({recent_authentication_at: new Date(Date.now() - 10 * 60 * 1000), authentication_strength: 'medium'})
      .where('account_id', '=', user.accountId).execute()

    const updated = await authed(user.accessToken, 'PATCH', '/v1/profiles/me', {
      handle: `  ${next.toUpperCase()}  `, displayName: 'Renamed Profile', bio: 'Renamed bio',
    })
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data).toMatchObject({handle: next, displayName: 'Renamed Profile', bio: 'Renamed bio'})

    const account = await db.selectFrom('greenfield_accounts').select('primary_handle')
      .where('account_id', '=', user.accountId).executeTakeFirstOrThrow()
    expect(account.primary_handle).toBe(next)
    const profile = await db.selectFrom('profiles').select(['handle', 'display_name', 'bio'])
      .where('actor_id', '=', `actor-${user.accountId}`).executeTakeFirstOrThrow()
    expect(profile).toEqual({handle: next, display_name: 'Renamed Profile', bio: 'Renamed bio'})
  })

  it('concurrent claim of one handle via two paths: exactly one wins', async () => {
    const a = await createVerifiedUser(h('hg'), 'Handle G')
    const b = await createVerifiedUser(h('hh'), 'Handle H')
    const contested = h('race')
    const [identity, bot] = await Promise.all([
      authed(a.accessToken, 'POST', '/v1/me/identities', {kind: 'team', handle: contested, displayName: 'Race Team'}),
      authed(b.accessToken, 'POST', '/v1/bots', {handle: contested, displayName: 'Race Bot'}),
    ])
    expect([identity.statusCode, bot.statusCode].sort()).toEqual([201, 409])
  })

  it('watchlist: idempotent, capped, private, freshly resolved, no claim conferred', async () => {
    const user = await createVerifiedUser(h('hi'), 'Handle I')
    const other = await createVerifiedUser(h('hj'), 'Handle J')
    const wanted = h('wanted')
    const added = await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${wanted}`)
    expect(added.statusCode, added.body).toBe(200)
    expect(added.json().data).toMatchObject({handle: wanted, status: 'available', watching: true})
    expect(added.json().data).not.toBeNull()
    const again = await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${wanted}`)
    expect(again.statusCode).toBe(200)
    expect(again.json().data.addedAt).toBe(added.json().data.addedAt)

    expect((await authed(user.accessToken, 'PUT', '/v1/me/handle-watchlist/modula.support')).statusCode).toBe(403)
    expect((await authed(user.accessToken, 'PUT', '/v1/me/handle-watchlist/ab')).statusCode).toBe(400)
    expect((await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${user.handle}`)).statusCode).toBe(409)

    // Watching confers nothing: somebody else simply claims it, and the
    // watchlist read tells the truth with no rarity and no owner.
    expect((await authed(other.accessToken, 'POST', '/v1/accounts/me/handle', {handle: wanted})).statusCode).toBe(200)
    const list = await authed(user.accessToken, 'GET', '/v1/me/handle-watchlist')
    expect(Object.keys(list.json().data)).toEqual(['items'])
    expect(list.json().data.items[0].addedAt).toBeTruthy()
    expect(list.json().data.items).toHaveLength(1)
    expect(list.json().data.items[0]).toMatchObject({handle: wanted, status: 'claimed', rarity: null})
    // Private: the other account's watchlist is empty, not shared.
    expect((await authed(other.accessToken, 'GET', '/v1/me/handle-watchlist')).json().data.items).toEqual([])

    // Cap: fill to 25, the 26th is a clean conflict. Limits cleared
    // first — PUTs spend the check budget now, and this test is the cap.
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    for (let i = 0; i < 24; i++) {
      const res = await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${h(`w${i}x`)}`)
      expect(res.statusCode, res.body).toBe(200)
    }
    const capped = await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${h('onemore')}`)
    expect(capped.statusCode).toBe(409)
    expect(capped.json().error.code).toBe('WATCHLIST_FULL')
    expect(capped.json().error.details).toMatchObject({cap: 25})

    const removed = await authed(user.accessToken, 'DELETE', `/v1/me/handle-watchlist/${wanted}`)
    expect(removed.json().data).toEqual({handle: wanted, watching: false})
    // Idempotent and never an envelope 404: deleting a handle that is
    // not watched (or does not exist) is still 200 with non-null data.
    const removedAgain = await authed(user.accessToken, 'DELETE', `/v1/me/handle-watchlist/${wanted}`)
    expect(removedAgain.statusCode).toBe(200)
    expect(removedAgain.json().data).toEqual({handle: wanted, watching: false})
    const unknown = await authed(user.accessToken, 'DELETE', `/v1/me/handle-watchlist/${h('neverexisted')}`)
    expect(unknown.statusCode).toBe(200)
    expect(unknown.json().data.watching).toBe(false)
  })

  it('claimed beats reserved and blocked; blocked table rows are generic', async () => {
    const user = await createVerifiedUser(h('hk'), 'Handle K')
    const other = await createVerifiedUser(h('hl'), 'Handle L')
    // A reserved word seeded after the claim never steals the name.
    await db.insertInto('greenfield_reserved_identifiers').values({
      identifier: user.handle, registry_version: 'test', applies_to: ['handle'], reason: 'test',
    }).execute()
    await db.insertInto('greenfield_blocked_handles').values({
      handle: h('badword'), category: 'abuse', source: 'test-reviewed', created_by: 'test',
    }).execute()
    const claimed = await authed(other.accessToken, 'POST', '/v1/handles/check', {handle: user.handle})
    expect(claimed.json().data.status).toBe('claimed')
    const blocked = await authed(other.accessToken, 'POST', '/v1/handles/check', {handle: h('badword')})
    expect(blocked.json().data).toMatchObject({status: 'blocked', reasonCode: 'not_allowed'})
    expect(JSON.stringify(blocked.json().data)).not.toContain('abuse')
  })

  it('durable rate limits: 30 checks a minute, then 429 with Retry-After, counts not strings', async () => {
    const user = await createVerifiedUser(h('hm'), 'Handle M')
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    for (let i = 0; i < 30; i++) {
      const res = await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: h(`probe${i}`)})
      expect(res.statusCode, res.body).toBe(200)
    }
    const limited = await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: h('probe31')})
    expect(limited.statusCode).toBe(429)
    expect(limited.json().error.code).toBe('RATE_LIMITED')
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0)
    const rows = await db.selectFrom('greenfield_auth_rate_limits').selectAll()
      .where('purpose', 'like', 'handle_check%').execute()
    expect(rows.length).toBeGreaterThan(0)
    expect(JSON.stringify(rows)).not.toContain('probe')
  })


  it('watchlist PUT is not a free oracle: it spends and obeys the same durable budget as the check', async () => {
    const user = await createVerifiedUser(h('hn'), 'Handle N')
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    for (let i = 0; i < 29; i++) {
      const res = await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: h(`oracle${i}`)})
      expect(res.statusCode, res.body).toBe(200)
    }
    // The 30th unit of the minute may be a PUT, and it answers normally.
    const watched = h('oraclewatch')
    const put = await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${watched}`)
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().data).toMatchObject({handle: watched, status: 'available', watching: true})
    // Budget spent: PUT/DELETE cycling buys no more answers. The refused
    // PUT resolves nothing, writes nothing, and carries Retry-After.
    expect((await authed(user.accessToken, 'DELETE', `/v1/me/handle-watchlist/${watched}`)).statusCode).toBe(200)
    const refused = await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${h('oraclenext')}`)
    expect(refused.statusCode).toBe(429)
    expect(refused.json().error.code).toBe('RATE_LIMITED')
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0)
    expect(refused.json().data ?? null).toBeNull()
    const rows = await db.selectFrom('greenfield_handle_watchlist').selectAll()
      .where('account_id', '=', user.accountId).execute()
    expect(rows).toEqual([])
    // And the check sees the same spent budget — one budget, not two.
    expect((await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: h('oraclelast')})).statusCode).toBe(429)
  })

  it('the 300/day window refuses check and PUT alike, resets when expired, and old rows are pruned', async () => {
    const user = await createVerifiedUser(h('ho'), 'Handle O')
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const now = new Date()
    // A spent day with a fresh minute: only the day window can refuse.
    await db.insertInto('greenfield_auth_rate_limits').values({
      rate_limit_key: `account:${user.accountId}`, purpose: 'handle_check_day',
      window_started_at: now, attempt_count: 300, blocked_until: null, updated_at: now,
    }).execute()
    // A long-expired hashed-IP row and an equally old auth row: the prune
    // takes the handle row only.
    const ancient = new Date(now.getTime() - 72 * 60 * 60 * 1000)
    await db.insertInto('greenfield_auth_rate_limits').values([
      {rate_limit_key: 'ip:ancient-handle-row', purpose: 'handle_check_ip_minute',
        window_started_at: ancient, attempt_count: 7, blocked_until: null, updated_at: ancient},
      {rate_limit_key: 'ip:ancient-auth-row', purpose: 'password_login',
        window_started_at: ancient, attempt_count: 7, blocked_until: null, updated_at: ancient},
    ]).execute()
    const check = await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: h('dayprobe')})
    expect(check.statusCode).toBe(429)
    expect(check.json().error.code).toBe('RATE_LIMITED')
    // Retry-After is the day window's, not the minute's.
    expect(Number(check.headers['retry-after'])).toBeGreaterThan(60 * 60)
    expect((await authed(user.accessToken, 'PUT', `/v1/me/handle-watchlist/${h('daywatch')}`)).statusCode).toBe(429)
    const remaining = await db.selectFrom('greenfield_auth_rate_limits').select(['rate_limit_key'])
      .where('rate_limit_key', 'like', 'ip:ancient%').execute()
    expect(remaining.map(row => row.rate_limit_key)).toEqual(['ip:ancient-auth-row'])
    // Window expired (started over a day ago): the same account checks again.
    await db.updateTable('greenfield_auth_rate_limits')
      .set({window_started_at: new Date(now.getTime() - 25 * 60 * 60 * 1000)})
      .where('rate_limit_key', '=', `account:${user.accountId}`)
      .where('purpose', '=', 'handle_check_day').execute()
    const after = await authed(user.accessToken, 'POST', '/v1/handles/check', {handle: h('dayprobe')})
    expect(after.statusCode, after.body).toBe(200)
    expect(after.json().data.status).toBe('available')
  })

  it('a separator variant of a verified primary handle is blocked generically, never for the holder', async () => {
    const star = await createVerifiedUser(h('vstar'), 'Verified Star')
    const other = await createVerifiedUser(h('hp'), 'Handle P')
    const variant = `${star.handle.slice(0, 2)}.${star.handle.slice(2)}`
    // Unverified, the variant is simply available.
    const before = await authed(other.accessToken, 'POST', '/v1/handles/check', {handle: variant})
    expect(before.json().data.status).toBe('available')
    const now = new Date()
    await db.insertInto('greenfield_verification_statuses').values({
      account_id: star.accountId, state: 'verified', verification_type: 'person',
      active_application_id: null, effective_at: now, reverification_due_at: null,
      revision: 1, updated_at: now, verified_via: 'application', verified_by_org_id: null,
    } as never)
      .onConflict(oc => oc.column('account_id').doUpdateSet({state: 'verified' as never, updated_at: now}))
      .execute()
    const blocked = await authed(other.accessToken, 'POST', '/v1/handles/check', {handle: variant})
    expect(blocked.json().data).toMatchObject({handle: variant, status: 'blocked', reasonCode: 'not_allowed', rarity: null})
    // Generic only: nothing says who is verified, and claiming it fails too.
    expect(JSON.stringify(blocked.json().data)).not.toContain(star.accountId)
    expect((await authed(other.accessToken, 'POST', '/v1/accounts/me/handle', {handle: variant})).statusCode).toBe(409)
    // The holder's own verified handle never blocks the holder.
    const own = await authed(star.accessToken, 'POST', '/v1/handles/check', {handle: variant})
    expect(own.json().data.status).toBe('available')
  })

  async function createVerifiedUser(handle: string, displayName: string) {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    return {accountId: account.json().data.accountId as string, accessToken, handle}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
