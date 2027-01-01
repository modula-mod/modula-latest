// I1 (migration 187): real Moliboo inventory and the Name
// Change Scroll. Born unnamed, first naming free, one free correction by
// default, scroll use atomic and idempotent, undo grace, safety rename
// always free, anti-dupe under concurrency, export and cascade deletion.
// Disposable Postgres only (MODULA_TEST_DATABASE_URL); no production data.
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {createServer} from '../src/app/create-server.js'
import {migrateUp} from '../src/database/migrate.js'
import {uuidv7} from '../src/lib/uuidv7.js'
import {
  MolibooInventoryService,
  molibooAnniversaryDate,
  NAME_CHANGE_SCROLL_ITEM_ID,
} from '../src/domains/moliboo-inventory/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIf = databaseUrl ? describe : describe.skip
type TestUser = {accountId: string; handle: string; accessToken: string}

describeIf('Moliboo inventory and Name Change Scroll (live Postgres)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let inventory: MolibooInventoryService
  let alice: TestUser
  let bob: TestUser
  let admin: TestUser
  const suffix = Date.now().toString(36)
  const adminHandle = `i1adm${suffix}`.slice(0, 20)

  async function createVerifiedUser(handle: string, displayName: string): Promise<TestUser> {
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register', payload: {email, password, handle, displayName, acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode).toBe(201)
    await app.inject({method: 'POST', url: '/v1/accounts/verify-email', payload: {token: register.json().data.verificationToken}})
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    const accessToken = session.json().data.accessToken as string
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me', headers: {authorization: `Bearer ${accessToken}`}})
    return {accountId: me.json().data.accountId, handle, accessToken}
  }

  const authed = (user: TestUser, method: string, url: string, payload?: unknown) =>
    app.inject({method: method as any, url, headers: {authorization: `Bearer ${user.accessToken}`}, ...(payload === undefined ? {} : {payload})})

  const stackQuantity = async (accountId: string) => {
    const rows = await sql<any>`SELECT COALESCE(SUM(quantity), 0)::int AS total FROM greenfield_moliboo_inventory_stacks WHERE account_id = ${accountId} AND item_id = ${NAME_CHANGE_SCROLL_ITEM_ID}`.execute(db)
    return rows.rows[0].total as number
  }

  const genesisRows = async (accountId: string) => {
    const instance = (await sql<any>`SELECT * FROM greenfield_moliboo_genesis_instances WHERE account_id = ${accountId}`.execute(db)).rows[0]
    const dna = (await sql<any>`SELECT * FROM greenfield_moliboo_genesis_dna WHERE instance_id = ${instance.instance_id}`.execute(db)).rows[0]
    const certificate = (await sql<any>`SELECT * FROM greenfield_moliboo_genesis_certificates WHERE instance_id = ${instance.instance_id}`.execute(db)).rows[0]
    return {instance, dna, certificate}
  }

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4047'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4047'
    process.env.MODULA_DATABASE_URL = databaseUrl!
    process.env.MODULA_DATABASE_MIGRATOR_URL = databaseUrl!
    process.env.MODULA_ALLOWED_ORIGINS = 'https://modula.digital,http://localhost:8081'
    process.env.MODULA_PREVIEW_WRITES_ENABLED = 'true'
    process.env.MODULA_INVITE_ONLY = 'true'
    process.env.MODULA_REGISTRATION_INVITE_CODES = 'test-invite'
    process.env.MODULA_ATPROTO_ENABLED = 'false'
    process.env.MODULA_RATE_LIMIT_ENABLED = 'false'
    process.env.MODULA_ADMIN_HANDLES = adminHandle
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    inventory = new MolibooInventoryService(db)
    await app.ready()
    alice = await createVerifiedUser(`i1a${suffix}`.slice(0, 20), 'Inventory Alice')
    bob = await createVerifiedUser(`i1b${suffix}`.slice(0, 20), 'Inventory Bob')
    admin = await createVerifiedUser(adminHandle, 'Inventory Admin')
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  it('is born unnamed: no Nebbi, Pip or form default, and first naming stays free', async () => {
    const genesis = await authed(alice, 'GET', '/v1/me/moliboo/genesis')
    expect(genesis.statusCode).toBe(200)
    expect(genesis.json().data.name).toBeNull()
    expect(genesis.json().data.characterId).toBeNull()

    const read = await authed(alice, 'GET', '/v1/me/moliboo/inventory')
    expect(read.statusCode).toBe(200)
    expect(read.json().data.naming).toMatchObject({named: false, firstNamingFree: true, safetyRenameAlwaysFree: true})
    expect(read.json().data.stacks).toEqual([])
    const scroll = read.json().data.definitions.find((d: any) => d.itemId === NAME_CHANGE_SCROLL_ITEM_ID)
    expect(scroll).toMatchObject({itemType: 'scroll', effectKind: 'name_change', stackable: true, boundDefault: true})

    // A scroll is never needed (or accepted) for first naming.
    await inventory.grant({accountId: alice.accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, source: 'qa_fixture', sourceRef: 'i1-test', idempotencyKey: `i1-first-${suffix}`})
    const refused = await authed(alice, 'POST', `/v1/me/moliboo/inventory/items/${NAME_CHANGE_SCROLL_ITEM_ID}/use`, {idempotencyKey: `i1-use-first-${suffix}`, name: 'Pip'})
    expect(refused.statusCode).toBe(409)
    expect(await stackQuantity(alice.accountId)).toBe(1)

    const named = await authed(alice, 'POST', '/v1/me/moliboo/genesis/name', {name: 'Tova'})
    expect(named.statusCode).toBe(200)
    expect(named.json().data.name).toBe('Tova')
    // Retry with the same name is a free no-op, never an allowance spend.
    expect((await authed(alice, 'POST', '/v1/me/moliboo/genesis/name', {name: 'Tova'})).statusCode).toBe(200)
    const after = await authed(alice, 'GET', '/v1/me/moliboo/inventory')
    expect(after.json().data.naming.freeCorrectionsRemaining).toBe(1)
  })

  it('allows one free correction by default, then requires a scroll; names are not unique', async () => {
    const correction = await authed(alice, 'POST', '/v1/me/moliboo/genesis/name', {name: 'Tove'})
    expect(correction.statusCode).toBe(200)
    const gated = await authed(alice, 'POST', '/v1/me/moliboo/genesis/name', {name: 'Third'})
    expect(gated.statusCode).toBe(409)
    expect(JSON.stringify(gated.json())).toContain('Name Change Scroll')
    // The gate never silently spends the scroll Alice is holding.
    expect(await stackQuantity(alice.accountId)).toBe(1)

    // A thousand Moliboos may share a name.
    await authed(bob, 'GET', '/v1/me/moliboo/genesis')
    const same = await authed(bob, 'POST', '/v1/me/moliboo/genesis/name', {name: 'Tove'})
    expect(same.statusCode).toBe(200)
    expect(same.json().data.name).toBe('Tove')
  })

  it('grants are source-idempotent and the admin route is admin-only', async () => {
    const replay = await inventory.grant({accountId: alice.accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, source: 'qa_fixture', sourceRef: 'i1-test', idempotencyKey: `i1-first-${suffix}`})
    expect(replay.replayed).toBe(true)
    expect(await stackQuantity(alice.accountId)).toBe(1)
    await expect(inventory.grant({accountId: alice.accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, quantity: 5, source: 'qa_fixture', sourceRef: 'i1-test', idempotencyKey: `i1-first-${suffix}`}))
      .rejects.toMatchObject({code: 'CONFLICT'})
    // Wardrobe is not granted here: no second wardrobe truth.
    const cosmetic = (await sql<any>`SELECT item_id FROM greenfield_moliboo_items WHERE item_type = 'cosmetic' AND active LIMIT 1`.execute(db)).rows[0]
    await expect(inventory.grant({accountId: alice.accountId, itemId: cosmetic.item_id, source: 'admin_grant', sourceRef: 'i1-test', idempotencyKey: `i1-cosmetic-${suffix}`}))
      .rejects.toMatchObject({code: 'VALIDATION_FAILED'})

    const forbidden = await authed(alice, 'POST', '/v1/admin/moliboo/inventory/grants', {
      accountId: alice.accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, sourceRef: 'self', idempotencyKey: `i1-self-${suffix}`,
    })
    expect(forbidden.statusCode).toBe(403)
    const granted = await authed(admin, 'POST', '/v1/admin/moliboo/inventory/grants', {
      accountId: alice.accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, quantity: 2, sourceRef: 'i1 operator grant', idempotencyKey: `i1-admin-${suffix}`,
    })
    expect(granted.statusCode).toBe(201)
    expect(granted.json().data.grant).toMatchObject({source: 'admin_grant', quantity: 2, bound: true})
    expect(await stackQuantity(alice.accountId)).toBe(3)
  })

  it('uses a scroll atomically and idempotently, touching only the name', async () => {
    const before = await genesisRows(alice.accountId)
    const use = await authed(alice, 'POST', `/v1/me/moliboo/inventory/items/${NAME_CHANGE_SCROLL_ITEM_ID}/use`, {
      idempotencyKey: `i1-use-1-${suffix}`, name: 'Maren',
    })
    expect(use.statusCode).toBe(200)
    expect(use.json().data.companion.name).toBe('Maren')
    expect(use.json().data.ledger).toMatchObject({entryType: 'consumption', effectKind: 'name_change', quantityDelta: -1})
    expect(use.json().data.ledger.undoUntil).toBeTruthy()
    expect(await stackQuantity(alice.accountId)).toBe(2)

    const replay = await authed(alice, 'POST', `/v1/me/moliboo/inventory/items/${NAME_CHANGE_SCROLL_ITEM_ID}/use`, {
      idempotencyKey: `i1-use-1-${suffix}`, name: 'Maren',
    })
    expect(replay.statusCode).toBe(200)
    expect(replay.json().data.replayed).toBe(true)
    expect(replay.json().data.ledger.ledgerId).toBe(use.json().data.ledger.ledgerId)
    expect(await stackQuantity(alice.accountId)).toBe(2)
    // The same key with a different name is a conflict, not a second spend.
    const conflict = await authed(alice, 'POST', `/v1/me/moliboo/inventory/items/${NAME_CHANGE_SCROLL_ITEM_ID}/use`, {
      idempotencyKey: `i1-use-1-${suffix}`, name: 'Other',
    })
    expect(conflict.statusCode).toBe(409)
    // Clients never declare effects or quantities. (Fastify strips unknown
    // body fields before the handler, so the service guard is tested here.)
    await expect(inventory.useItem(alice.accountId, NAME_CHANGE_SCROLL_ITEM_ID, {
      idempotencyKey: `i1-use-x-${suffix}`, name: 'Other', effectKind: 'bond', quantity: 99,
    } as any)).rejects.toMatchObject({code: 'VALIDATION_FAILED'})
    expect(await stackQuantity(alice.accountId)).toBe(2)

    const after = await genesisRows(alice.accountId)
    expect(after.dna).toEqual(before.dna)
    expect(after.certificate).toEqual(before.certificate)
    expect({...after.instance, name: null, updated_at: null}).toEqual({...before.instance, name: null, updated_at: null})

    const history = await authed(alice, 'GET', '/v1/me/moliboo/name-history')
    expect(history.json().data.history.map((h: any) => [h.kind, h.newName])).toEqual([
      ['first_naming', 'Tova'], ['free_correction', 'Tove'], ['scroll', 'Maren'],
    ])
    // History is private: Bob sees only his own.
    const bobs = await authed(bob, 'GET', '/v1/me/moliboo/name-history')
    expect(JSON.stringify(bobs.json())).not.toContain('Maren')
  })

  it('undoes inside the grace window without a second scroll, exactly once', async () => {
    const use = await inventory.useItem(alice.accountId, NAME_CHANGE_SCROLL_ITEM_ID, {idempotencyKey: `i1-use-2-${suffix}`, name: 'Sable'})
    expect(await stackQuantity(alice.accountId)).toBe(1)
    const undone = await authed(alice, 'POST', `/v1/me/moliboo/inventory/ledger/${use.ledger.ledgerId}/undo`, {idempotencyKey: `i1-undo-2-${suffix}`})
    expect(undone.statusCode).toBe(200)
    expect(undone.json().data.companion.name).toBe('Maren')
    expect(undone.json().data.ledger).toMatchObject({entryType: 'undo', quantityDelta: 0, undoesLedgerId: use.ledger.ledgerId})
    // No refund, no second scroll spent.
    expect(await stackQuantity(alice.accountId)).toBe(1)
    const again = await authed(alice, 'POST', `/v1/me/moliboo/inventory/ledger/${use.ledger.ledgerId}/undo`, {idempotencyKey: `i1-undo-2b-${suffix}`})
    expect(again.statusCode).toBe(409)

    // An expired window refuses plainly (clock injected, nothing faked).
    const late = new MolibooInventoryService(db, {now: () => new Date(Date.now() + 60 * 60_000)})
    const third = await inventory.useItem(alice.accountId, NAME_CHANGE_SCROLL_ITEM_ID, {idempotencyKey: `i1-use-3-${suffix}`, name: 'Wren'})
    await expect(late.undoUse(alice.accountId, third.ledger.ledgerId, {idempotencyKey: `i1-undo-3-${suffix}`}))
      .rejects.toMatchObject({code: 'CONFLICT'})
    expect(await stackQuantity(alice.accountId)).toBe(0)
    // Empty stack: no negative quantity, no invented scroll.
    await expect(inventory.useItem(alice.accountId, NAME_CHANGE_SCROLL_ITEM_ID, {idempotencyKey: `i1-use-4-${suffix}`, name: 'Nope'}))
      .rejects.toMatchObject({code: 'CONFLICT'})
    expect(await stackQuantity(alice.accountId)).toBe(0)
  })

  it('cannot be duped by concurrent uses of the last scroll', async () => {
    await inventory.nameCompanion(bob.accountId, 'Tove Corrected')
    await inventory.grant({accountId: bob.accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, source: 'qa_fixture', sourceRef: 'i1-race', idempotencyKey: `i1-race-${suffix}`})
    const results = await Promise.allSettled([
      inventory.useItem(bob.accountId, NAME_CHANGE_SCROLL_ITEM_ID, {idempotencyKey: `i1-race-a-${suffix}`, name: 'Racer A'}),
      inventory.useItem(bob.accountId, NAME_CHANGE_SCROLL_ITEM_ID, {idempotencyKey: `i1-race-b-${suffix}`, name: 'Racer B'}),
    ])
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(await stackQuantity(bob.accountId)).toBe(0)
    const ledger = await sql<any>`SELECT count(*)::int AS total FROM greenfield_moliboo_inventory_ledger WHERE account_id = ${bob.accountId} AND entry_type = 'consumption'`.execute(db)
    expect(ledger.rows[0].total).toBe(1)
  })

  it('keeps grants and ledger append-only while the account exists', async () => {
    await expect(sql`UPDATE greenfield_moliboo_inventory_ledger SET quantity_delta = 0 WHERE account_id = ${bob.accountId}`.execute(db))
      .rejects.toThrow(/append-only/)
    await expect(sql`DELETE FROM greenfield_moliboo_inventory_grants WHERE account_id = ${bob.accountId}`.execute(db))
      .rejects.toThrow(/append-only/)
    await expect(sql`UPDATE greenfield_moliboo_inventory_stacks SET quantity = -1 WHERE account_id = ${bob.accountId}`.execute(db))
      .rejects.toThrow()
  })

  it('supports instances for a non-stackable scroll definition', async () => {
    const itemId = `moliboo.item.i1_instance_scroll_${suffix.replace(/[^a-z0-9]/g, '')}`
    await sql`INSERT INTO greenfield_moliboo_items (item_id, name, slot, rarity, access, icon_key, active, item_type, wearable, effect_kind, stackable, bound_default, description)
      VALUES (${itemId}, 'I1 Instance Scroll', 'none', 'rare', 'earnable', 'scroll.test', TRUE, 'scroll', FALSE, 'name_change', FALSE, TRUE, 'Disposable test definition.')`.execute(db)
    try {
      const grant = await inventory.grant({accountId: bob.accountId, itemId, quantity: 2, source: 'qa_fixture', sourceRef: 'i1-instance', idempotencyKey: `i1-instance-${suffix}`})
      expect(grant.grant.inventoryInstanceIds).toHaveLength(2)
      const read = await inventory.inventory(bob.accountId)
      expect(read.instances.filter(i => i.itemId === itemId)).toHaveLength(2)
      const used = await inventory.useItem(bob.accountId, itemId, {idempotencyKey: `i1-instance-use-${suffix}`, name: 'Instance Name'})
      expect(used.ledger.inventoryInstanceId).toBeTruthy()
      expect((await inventory.inventory(bob.accountId)).instances.filter(i => i.itemId === itemId)).toHaveLength(1)
    } finally {
      await sql`UPDATE greenfield_moliboo_items SET active = FALSE WHERE item_id = ${itemId}`.execute(db)
    }
  })

  it('exports inventory, grants, ledger, entitlements and name history', async () => {
    await sql`INSERT INTO greenfield_moliboo_inventory_entitlements (account_id, entitlement_key, version, source_item_id)
      VALUES (${alice.accountId}, ${`i1.test.${suffix}`}, 1, ${NAME_CHANGE_SCROLL_ITEM_ID})`.execute(db)
    await db.updateTable('greenfield_sessions')
      .set({authentication_strength: 'strong', recent_authentication_at: new Date()} as any)
      .where('account_id', '=', alice.accountId).execute()
    const res = await authed(alice, 'GET', '/v1/me/export')
    expect(res.statusCode).toBe(200)
    const moliboo = res.json().data.moliboo
    expect(moliboo.name).toBe('Wren')
    expect(moliboo.inventory.grants.length).toBeGreaterThanOrEqual(2)
    expect(moliboo.inventory.ledger.some((e: any) => e.entryType === 'consumption')).toBe(true)
    expect(moliboo.inventory.ledger.some((e: any) => e.entryType === 'undo')).toBe(true)
    expect(moliboo.inventory.entitlements).toHaveLength(1)
    expect(moliboo.nameHistory.map((h: any) => h.newName)).toContain('Wren')
    // The DNA seed still never leaves.
    expect(JSON.stringify(moliboo)).not.toContain('dnaSeed')
  })

  it('safety rename is always free, never item-gated, and purges earlier names', async () => {
    expect(await stackQuantity(alice.accountId)).toBe(0)
    const before = await genesisRows(alice.accountId)
    const renamed = await authed(alice, 'POST', '/v1/me/moliboo/name/safety-rename', {name: 'Safe Name'})
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().data.name).toBe('Safe Name')
    const history = await authed(alice, 'GET', '/v1/me/moliboo/name-history')
    expect(history.json().data.history).toHaveLength(1)
    expect(history.json().data.history[0]).toMatchObject({kind: 'safety', previousName: null, newName: 'Safe Name'})
    expect(JSON.stringify(history.json())).not.toContain('Wren')
    // The append-only ledger survives, nameless.
    const ledger = await authed(alice, 'GET', '/v1/me/moliboo/inventory/ledger')
    expect(ledger.json().data.entries.length).toBeGreaterThan(0)
    expect(JSON.stringify(ledger.json())).not.toContain('Wren')
    const after = await genesisRows(alice.accountId)
    expect(after.dna).toEqual(before.dna)
    expect(after.certificate).toEqual(before.certificate)
  })

  it('does not leak the scroll into the wardrobe catalogue', async () => {
    const items = await authed(alice, 'GET', '/v1/moliboo/catalogue/items')
    expect(items.statusCode).toBe(200)
    expect(items.json().data.items.some((i: any) => i.itemId === NAME_CHANGE_SCROLL_ITEM_ID)).toBe(false)
    expect((await app.inject({method: 'GET', url: '/v1/me/moliboo/inventory'})).statusCode).toBe(401)
  })

  it('earns a scroll at the first milestone and each anniversary, once each, no fake season', async () => {
    // 29 February births celebrate on 28 February in non-leap years.
    expect(molibooAnniversaryDate(new Date('2024-02-29T10:00:00Z'), 1).toISOString()).toBe('2025-02-28T10:00:00.000Z')
    expect(molibooAnniversaryDate(new Date('2024-02-29T10:00:00Z'), 4).toISOString()).toBe('2028-02-29T10:00:00.000Z')

    const accountId = uuidv7()
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId, primary_handle: `i1earn${suffix}`.slice(0, 30), status: 'active', created_at: now, updated_at: now,
    } as any).execute()
    await inventory.nameCompanion(accountId, 'Earner')
    await inventory.nameCompanion(accountId, 'Earner Corrected')
    // Nothing earned yet: the gate holds and no scroll is invented.
    let read = await inventory.inventory(accountId)
    expect(read.stacks).toEqual([])
    expect(read.naming.earnedScrolls).toEqual({
      firstMilestoneGranted: false, anniversariesGranted: [],
      seasonalQuest: 'parked_no_seasonal_quest_substrate',
    })

    // A completed DAILY quest is not a milestone.
    await sql`INSERT INTO greenfield_moliboo_quest_progress (account_id, quest_id, period_key, progress, completed_at)
      VALUES (${accountId}, 'moliboo.quest.daily_care_trio', 'i1-test-day', 3, NOW())`.execute(db)
    expect((await inventory.inventory(accountId)).stacks).toEqual([])

    // The first completed achievement is the first milestone: one bound
    // scroll, settled by the read itself, never twice.
    await sql`INSERT INTO greenfield_moliboo_quest_progress (account_id, quest_id, period_key, progress, completed_at)
      VALUES (${accountId}, 'moliboo.quest.ach_first_outfit', 'lifetime', 1, NOW())`.execute(db)
    read = await inventory.inventory(accountId)
    expect(await stackQuantity(accountId)).toBe(1)
    expect(read.stacks).toMatchObject([{itemId: NAME_CHANGE_SCROLL_ITEM_ID, bound: true, quantity: 1}])
    expect(read.naming.earnedScrolls.firstMilestoneGranted).toBe(true)
    await inventory.inventory(accountId)
    await inventory.settleEarnedNameScrolls(accountId)
    expect(await stackQuantity(accountId)).toBe(1)
    // A second achievement is not a second first milestone.
    await sql`INSERT INTO greenfield_moliboo_quest_progress (account_id, quest_id, period_key, progress, completed_at)
      VALUES (${accountId}, 'moliboo.quest.ach_stylist', 'lifetime', 5, NOW())`.execute(db)
    await inventory.inventory(accountId)
    expect(await stackQuantity(accountId)).toBe(1)

    // The earned scroll really opens the gate.
    const used = await inventory.useItem(accountId, NAME_CHANGE_SCROLL_ITEM_ID, {idempotencyKey: `i1-earn-use-${suffix}`, name: 'Milestone Name'})
    expect(used.companion.name).toBe('Milestone Name')
    expect(await stackQuantity(accountId)).toBe(0)

    // Anniversaries come from the real immutable born_at (clock injected
    // two years and two days on): years 1 and 2, once each, including the
    // year a returning account missed.
    const {instance} = await genesisRows(accountId)
    const twoYearsOn = new Date(molibooAnniversaryDate(new Date(instance.born_at), 2).getTime() + 2 * 86_400_000)
    const later = new MolibooInventoryService(db, {now: () => twoYearsOn})
    read = await later.inventory(accountId)
    expect(await stackQuantity(accountId)).toBe(2)
    expect(read.naming.earnedScrolls.anniversariesGranted).toEqual([1, 2])
    await later.inventory(accountId)
    expect(await stackQuantity(accountId)).toBe(2)
    // Before the third anniversary, no third scroll.
    const dayBeforeThird = new MolibooInventoryService(db, {
      now: () => new Date(molibooAnniversaryDate(new Date(instance.born_at), 3).getTime() - 86_400_000),
    })
    await dayBeforeThird.inventory(accountId)
    expect(await stackQuantity(accountId)).toBe(2)

    const grants = await sql<any>`SELECT source, source_ref, bound, quantity FROM greenfield_moliboo_inventory_grants
      WHERE account_id = ${accountId} ORDER BY idempotency_key`.execute(db)
    expect(grants.rows).toHaveLength(3)
    expect(grants.rows.every((g: any) => g.source === 'milestone' && g.bound === true && g.quantity === 1)).toBe(true)
    // A grant key replayed with a different source reference is a conflict.
    await expect(inventory.grant({
      accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, source: 'milestone',
      sourceRef: 'genesis_anniversary:99', idempotencyKey: 'name-scroll:anniversary-1',
    })).rejects.toMatchObject({code: 'CONFLICT'})
  })

  it('treats a safety rename of an unnamed companion as the free first naming', async () => {
    const accountId = uuidv7()
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId, primary_handle: `i1safe${suffix}`.slice(0, 30), status: 'active', created_at: now, updated_at: now,
    } as any).execute()
    const named = await inventory.safetyRename(accountId, 'First Safe')
    expect(named.name).toBe('First Safe')
    const read = await inventory.inventory(accountId)
    expect(read.naming.freeCorrectionsRemaining).toBe(1)
    expect((await inventory.nameHistory(accountId)).history).toMatchObject([{kind: 'first_naming', newName: 'First Safe'}])
  })

  it('cascades every inventory table on account deletion', async () => {
    const accountId = uuidv7()
    const now = new Date()
    await db.insertInto('greenfield_accounts').values({
      account_id: accountId, primary_handle: `i1del${suffix}`.slice(0, 30), status: 'active', created_at: now, updated_at: now,
    } as any).execute()
    await inventory.nameCompanion(accountId, 'Ephemeral')
    await inventory.nameCompanion(accountId, 'Ephemeral Corrected')
    await inventory.grant({accountId, itemId: NAME_CHANGE_SCROLL_ITEM_ID, quantity: 2, source: 'qa_fixture', sourceRef: 'i1-delete', idempotencyKey: `i1-delete-${suffix}`})
    await inventory.useItem(accountId, NAME_CHANGE_SCROLL_ITEM_ID, {idempotencyKey: `i1-delete-use-${suffix}`, name: 'Gone Soon'})
    await sql`INSERT INTO greenfield_moliboo_inventory_entitlements (account_id, entitlement_key) VALUES (${accountId}, ${`i1.delete.${suffix}`})`.execute(db)

    await sql`DELETE FROM greenfield_accounts WHERE account_id = ${accountId}`.execute(db)
    for (const table of [
      'greenfield_moliboo_inventory_stacks', 'greenfield_moliboo_inventory_instances',
      'greenfield_moliboo_inventory_grants', 'greenfield_moliboo_inventory_ledger',
      'greenfield_moliboo_name_history', 'greenfield_moliboo_naming_state',
      'greenfield_moliboo_inventory_entitlements', 'greenfield_moliboo_genesis_instances',
    ]) {
      const rows = await sql<any>`SELECT count(*)::int AS total FROM ${sql.table(table)} WHERE account_id = ${accountId}`.execute(db)
      expect(rows.rows[0].total, table).toBe(0)
    }
  })
})
