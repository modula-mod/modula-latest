import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    MODULA_ENVIRONMENT: 'development',
    MODULA_TEST_INBAND_AUTH_TOKENS: '1',
    MODULA_API_HOST: '127.0.0.1',
    MODULA_API_PORT: '4041',
    MODULA_PUBLIC_API_URL: 'http://127.0.0.1:4041',
    MODULA_PUBLIC_WEB_URL: 'https://modula.digital',
    MODULA_DATABASE_URL: databaseUrl!,
    MODULA_DATABASE_MIGRATOR_URL: databaseUrl!,
    MODULA_ALLOWED_ORIGINS: 'http://localhost:8081',
    MODULA_PREVIEW_WRITES_ENABLED: 'true',
    MODULA_WANT_BOARD_ENABLED: 'true',
    MODULA_ATPROTO_ENABLED: 'false',
    MODULA_RATE_LIMIT_ENABLED: 'false',
    ...overrides,
  }
}

describeIfDb('switching: importers, want board, things', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  let userCounter = 0

  beforeAll(async () => {
    const env = configEnv({
      MODULA_INVITE_ONLY: 'true',
      MODULA_REGISTRATION_INVITE_CODES: 'test-invite',
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital,http://localhost:8081',
    })
    for (const [key, value] of Object.entries(env)) process.env[key] = value
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
  })

  async function authed(token: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${token}`},
      ...(payload === undefined ? {} : {payload})})
  }

  async function createVerifiedUser() {
    userCounter += 1
    const handle = `sw${runSuffix}${userCounter}`.slice(0, 20)
    const password = 'secure-pass-word-1'
    const email = `${handle}@example.com`
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email, password, handle, displayName: 'Switching User', dateOfBirth: '1990-01-01', acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode).toBe(200)
    const session = await app.inject({method: 'POST', url: '/v1/sessions', payload: {email, password}})
    expect([200, 201]).toContain(session.statusCode)
    const accessToken = session.json().data.accessToken as string
    const account = await app.inject({method: 'GET', url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${accessToken}`}})
    return {accountId: account.json().data.accountId as string, accessToken, handle}
  }

  it('requires authentication everywhere', async () => {
    for (const url of ['/v1/me/imports', '/v1/me/imported-records', '/v1/wants', '/v1/me/things']) {
      const response = await app.inject({method: 'GET', url})
      expect(response.statusCode, url).toBe(401)
    }
  })

  it('dry run stores nothing, commit is idempotent, undo removes only its own records', async () => {
    const user = await createVerifiedUser()
    const other = await createVerifiedUser()
    const file = {
      format: 'vcard', filename: '../../contacts.vcf',
      content: [
        'BEGIN:VCARD', 'FN:Maria Popescu', 'EMAIL:maria@example.com', 'UID:c1', 'END:VCARD',
        'BEGIN:VCARD', 'FN:Andrei Test', 'END:VCARD',
        'BEGIN:VCARD', 'EMAIL:noname@example.com', 'END:VCARD',
      ].join('\n'),
    }
    const dry = await authed(user.accessToken, 'POST', '/v1/me/imports/dry-run', file)
    expect(dry.statusCode, dry.body).toBe(200)
    expect(dry.json().data).toMatchObject({
      stored: false, importableCount: 2, skippedCount: 1, sourceFilename: 'contacts.vcf',
    })
    const afterDry = await authed(user.accessToken, 'GET', '/v1/me/imports')
    expect(afterDry.json().data.items).toHaveLength(0)

    const commit = await authed(user.accessToken, 'POST', '/v1/me/imports', file)
    expect(commit.statusCode, commit.body).toBe(201)
    const batch = commit.json().data.batch
    expect(batch).toMatchObject({recordCount: 2, skippedCount: 1, status: 'committed'})

    const again = await authed(user.accessToken, 'POST', '/v1/me/imports', file)
    expect(again.statusCode).toBe(200)
    expect(again.json().data).toMatchObject({created: false})
    expect(again.json().data.batch.id).toBe(batch.id)

    const records = await authed(user.accessToken, 'GET', '/v1/me/imported-records?kind=contact')
    expect(records.json().data.items).toHaveLength(2)
    expect(records.json().data.items[0].provenance).toMatchObject({
      batchId: batch.id, sourceFilename: 'contacts.vcf', parserVersion: 'switching-importers-v1',
    })
    // Account-private.
    const others = await authed(other.accessToken, 'GET', '/v1/me/imported-records')
    expect(others.json().data.items).toHaveLength(0)
    const otherUndo = await authed(other.accessToken, 'POST', `/v1/me/imports/${batch.id}/undo`, {})
    expect(otherUndo.statusCode).toBe(404)

    // A second file overlapping the first: the shared contact belongs to the
    // first batch, so undoing the second must not take it away.
    const second = await authed(user.accessToken, 'POST', '/v1/me/imports', {
      format: 'vcard', filename: 'more.vcf',
      content: [
        'BEGIN:VCARD', 'FN:Maria Popescu', 'EMAIL:maria@example.com', 'UID:c1', 'END:VCARD',
        'BEGIN:VCARD', 'FN:New Person', 'END:VCARD',
      ].join('\n'),
    })
    expect(second.statusCode, second.body).toBe(201)
    expect(second.json().data.batch).toMatchObject({recordCount: 1, duplicateCount: 1})
    const undoSecond = await authed(user.accessToken, 'POST',
      `/v1/me/imports/${second.json().data.batch.id}/undo`, {})
    expect(undoSecond.json().data.removedCount).toBe(1)
    const remaining = await authed(user.accessToken, 'GET', '/v1/me/imported-records?kind=contact')
    expect(remaining.json().data.items).toHaveLength(2)

    const undo = await authed(user.accessToken, 'POST', `/v1/me/imports/${batch.id}/undo`, {})
    expect(undo.json().data).toMatchObject({removedCount: 2})
    expect(undo.json().data.batch.status).toBe('undone')
    const empty = await authed(user.accessToken, 'GET', '/v1/me/imported-records')
    expect(empty.json().data.items).toHaveLength(0)
    // After an undo the same file may come back.
    const reimport = await authed(user.accessToken, 'POST', '/v1/me/imports', file)
    expect(reimport.statusCode).toBe(201)
  })

  it('refuses a hostile file over the wire', async () => {
    const user = await createVerifiedUser()
    const response = await authed(user.accessToken, 'POST', '/v1/me/imports', {
      format: 'csv-notes', filename: 'notes.csv', content: '__proto__,title\npolluted,x\n',
    })
    expect(response.statusCode).toBe(400)
    expect(({} as any).polluted).toBeUndefined()
  })

  it('want board: deduplicated wants, real joins, an expiring claim, no money', async () => {
    const asker = await createVerifiedUser()
    const joiner = await createVerifiedUser()
    const builder = await createVerifiedUser()
    const title = `Caravan pitch diary ${runSuffix}`
    const created = await authed(asker.accessToken, 'POST', '/v1/wants', {
      title, description: 'A diary for pitches, arrivals and the quiet field.',
      contributionType: 'module',
    })
    expect(created.statusCode, created.body).toBe(201)
    const want = created.json().data.want
    expect(want).toMatchObject({status: 'open', joinCount: 1, joined: true, mine: true})
    expect(JSON.stringify(want)).not.toMatch(/price|pledge|bounty|amount|currency/i)

    // Same want, different punctuation: join it, do not split it.
    const duplicate = await authed(joiner.accessToken, 'POST', '/v1/wants', {
      title: `${title.replaceAll(' ', '-')}!`,
      description: 'Same thing, asked again with different punctuation.',
      contributionType: 'module',
    })
    expect(duplicate.statusCode).toBe(200)
    expect(duplicate.json().data.created).toBe(false)
    expect(duplicate.json().data.want.id).toBe(want.id)

    const joined = await authed(joiner.accessToken, 'POST', `/v1/wants/${want.id}/join`, {})
    expect(joined.json().data.joinCount).toBe(2)
    const rejoined = await authed(joiner.accessToken, 'POST', `/v1/wants/${want.id}/join`, {})
    expect(rejoined.json().data.joinCount).toBe(2)

    // A claim may only link your own Forge draft.
    const bogus = await authed(builder.accessToken, 'POST', `/v1/wants/${want.id}/claim`,
      {forgeDraftId: '00000000-0000-4000-8000-000000000001'})
    expect(bogus.statusCode).toBe(400)

    const claimed = await authed(builder.accessToken, 'POST', `/v1/wants/${want.id}/claim`, {})
    expect(claimed.statusCode, claimed.body).toBe(200)
    expect(claimed.json().data.status).toBe('claimed')
    expect(claimed.json().data.claim.mine).toBe(true)
    expect(new Date(claimed.json().data.claim.expiresAt).valueOf()).toBeGreaterThan(Date.now())

    const repeated = await authed(builder.accessToken, 'POST', `/v1/wants/${want.id}/claim`, {})
    expect(repeated.statusCode).toBe(409)
    const rival = await authed(joiner.accessToken, 'POST', `/v1/wants/${want.id}/claim`, {})
    expect(rival.statusCode).toBe(409)
    const closeWhileClaimed = await authed(asker.accessToken, 'POST', `/v1/wants/${want.id}/close`, {})
    expect(closeWhileClaimed.statusCode).toBe(409)
    const releaseByOther = await authed(asker.accessToken, 'POST', `/v1/wants/${want.id}/release`, {})
    expect(releaseByOther.statusCode).toBe(409)

    // A lapsed claim is open again, in reads and in the next claim.
    await sql`UPDATE greenfield_wants SET claim_expires_at = NOW() - interval '1 day'
              WHERE id = ${want.id}`.execute(db)
    const lapsed = await authed(asker.accessToken, 'GET', `/v1/wants/${want.id}`)
    expect(lapsed.json().data).toMatchObject({status: 'open', claim: null})
    const reclaimed = await authed(joiner.accessToken, 'POST', `/v1/wants/${want.id}/claim`, {})
    expect(reclaimed.statusCode).toBe(200)
    const released = await authed(joiner.accessToken, 'POST', `/v1/wants/${want.id}/release`, {})
    expect(released.json().data.status).toBe('open')
    const closed = await authed(asker.accessToken, 'POST', `/v1/wants/${want.id}/close`, {})
    expect(closed.json().data.status).toBe('closed')
    const board = await authed(asker.accessToken, 'GET', '/v1/wants?status=closed&contributionType=module')
    expect(board.statusCode, board.body).toBe(200)
    expect(board.json().data.items.some((w: any) => w.id === want.id)).toBe(true)
  })

  it('imports a calendar and notes through the same provenance path', async () => {
    const user = await createVerifiedUser()
    const ics = await authed(user.accessToken, 'POST', '/v1/me/imports', {
      format: 'icalendar', filename: 'cal.ics',
      content: ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'SUMMARY:Dentist',
        'DTSTART;TZID=Europe/London:20270105T093000', 'END:VEVENT', 'END:VCALENDAR'].join('\n'),
    })
    expect(ics.statusCode, ics.body).toBe(201)
    const csv = await authed(user.accessToken, 'POST', '/v1/me/imports', {
      format: 'csv-notes', filename: 'notes.csv', content: 'title,body\nHello,World\n',
    })
    expect(csv.statusCode, csv.body).toBe(201)
    const events = await authed(user.accessToken, 'GET', '/v1/me/imported-records?kind=event')
    expect(events.json().data.items[0].payload.start).toEqual({
      dateTime: '2027-01-05T09:30:00', timeZone: 'Europe/London',
    })
    const notes = await authed(user.accessToken, 'GET', '/v1/me/imported-records?kind=note')
    expect(notes.json().data.items).toHaveLength(1)
  })

  it('things: chain history survives the sale, private notes do not travel', async () => {
    const seller = await createVerifiedUser()
    const buyer = await createVerifiedUser()
    const stranger = await createVerifiedUser()
    const created = await authed(seller.accessToken, 'POST', '/v1/me/things', {
      kind: 'caravan', label: 'The blue caravan', description: 'Two berth, loved.',
    })
    expect(created.statusCode, created.body).toBe(201)
    const thing = created.json().data

    const chain = await authed(seller.accessToken, 'POST', `/v1/me/things/${thing.id}/history`, {
      entryType: 'service', visibility: 'chain', body: 'Brakes serviced.', occurredOn: '2026-06-01',
    })
    expect(chain.statusCode, chain.body).toBe(201)
    expect(chain.json().data.selfReported).toBe(true)
    const priv = await authed(seller.accessToken, 'POST', `/v1/me/things/${thing.id}/history`, {
      entryType: 'note', visibility: 'private', body: 'Spare key is under the step.',
    })
    expect(priv.statusCode).toBe(201)

    // Ownership is the server's word; the schema refuses it from a person.
    const forged = await authed(seller.accessToken, 'POST', `/v1/me/things/${thing.id}/history`, {
      entryType: 'ownership', visibility: 'chain', body: 'Owned by royalty, honest.',
    })
    expect(forged.statusCode).toBe(400)
    // Not yours reads as not existing.
    const peek = await authed(stranger.accessToken, 'GET', `/v1/me/things/${thing.id}`)
    expect(peek.statusCode).toBe(404)
    // Chain history cannot be erased, even by its author, even in SQL.
    const erase = await authed(seller.accessToken, 'DELETE',
      `/v1/me/things/${thing.id}/history/${chain.json().data.id}`)
    expect(erase.statusCode).toBe(409)
    await expect(sql`DELETE FROM greenfield_thing_history WHERE id = ${chain.json().data.id}`.execute(db))
      .rejects.toThrow(/correction/)
    await expect(sql`UPDATE greenfield_thing_history SET body = 'Never serviced'
                      WHERE id = ${chain.json().data.id}`.execute(db)).rejects.toThrow(/append-only/)

    const offer = await authed(seller.accessToken, 'POST', `/v1/me/things/${thing.id}/transfer-offers`,
      {toHandle: buyer.handle})
    expect(offer.statusCode, offer.body).toBe(201)
    // Until acceptance: kind and label only.
    const offers = await authed(buyer.accessToken, 'GET', '/v1/me/thing-transfer-offers')
    expect(offers.json().data.items).toHaveLength(1)
    expect(JSON.stringify(offers.json().data)).not.toContain('Brakes')
    const beforeAccept = await authed(buyer.accessToken, 'GET', `/v1/me/things/${thing.id}`)
    expect(beforeAccept.statusCode).toBe(404)
    // Only the named person can answer.
    const stolen = await authed(stranger.accessToken, 'POST',
      `/v1/me/thing-transfer-offers/${offer.json().data.id}/accept`, {})
    expect(stolen.statusCode).toBe(404)

    const accepted = await authed(buyer.accessToken, 'POST',
      `/v1/me/thing-transfer-offers/${offer.json().data.id}/accept`, {})
    expect(accepted.statusCode, accepted.body).toBe(200)
    const nowMine = await authed(buyer.accessToken, 'GET', `/v1/me/things/${thing.id}`)
    expect(nowMine.statusCode).toBe(200)
    const bodies = nowMine.json().data.history.map((h: any) => h.body)
    expect(bodies).toContain('Brakes serviced.')
    expect(bodies.join(' ')).not.toContain('Spare key')
    const ownership = nowMine.json().data.history.filter((h: any) => h.entryType === 'ownership')
    expect(ownership).toHaveLength(2)
    expect(ownership.every((h: any) => h.selfReported === false)).toBe(true)
    const sellerView = await authed(seller.accessToken, 'GET', `/v1/me/things/${thing.id}`)
    expect(sellerView.statusCode).toBe(404)
    const privatePath = `/v1/me/things/${thing.id}/history/${priv.json().data.id}`
    expect((await authed(buyer.accessToken, 'DELETE', privatePath)).statusCode).toBe(409)
    expect((await authed(seller.accessToken, 'DELETE', privatePath)).statusCode).toBe(200)
    const next = await authed(buyer.accessToken, 'GET', `/v1/me/things/${thing.id}?after=${chain.json().data.id}`)
    expect(next.json().data.history.map((entry: any) => entry.entryType)).toEqual(['ownership'])
  })
})
