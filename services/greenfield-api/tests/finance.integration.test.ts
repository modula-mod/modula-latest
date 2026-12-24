import {randomUUID} from 'node:crypto'
import {rm} from 'node:fs/promises'

import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'
import {AccountExportService} from '../src/domains/account-export/service.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

/**
 * Finance bookkeeping (migration 180) on disposable Postgres, with
 * monetisation and Stripe absent throughout: honest zeros, bookkeeping
 * in full, cross-account denial on every id route, idempotent replay,
 * frozen sent invoices, sequential numbering under concurrency,
 * overpayment refusal, receipt binding, the activity UNION, overview
 * month/timezone edges, a correct balance past 200 ledger rows (the
 * settings-v2 bug), pending money excluded, caps, and data-delete
 * leaving the creator ledger alone.
 */
describeIfDb('GreenField Finance domain (migration 180)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let runSuffix = ''
  const mediaRoot = `/tmp/modula-finance-${process.pid}`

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
    delete process.env.MODULA_MONETISATION_ENABLED
    delete process.env.MODULA_STRIPE_SECRET_KEY
    await migrateUp(databaseUrl!)
    const created = await createServer(loadConfig())
    app = created.app
    db = created.db
    await db.deleteFrom('greenfield_auth_rate_limits').execute()
    await app.ready()
    runSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  it('runs the migration chain to 186 and requires authentication', async () => {
    const version = await db.selectFrom('schema_metadata').select('value')
      .where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('190')
    expect((await app.inject({method: 'GET', url: '/v1/me/finance/overview'})).statusCode).toBe(401)
  })

  it('provider absent: honest zeros and reason, bookkeeping in full', async () => {
    const owner = await createVerifiedUser(`fa${runSuffix}`.slice(0, 20), 'Finance A')
    const overview = await authed(owner.accessToken, 'GET', '/v1/me/finance/overview?month=2026-12&today=2026-12-10')
    expect(overview.statusCode, overview.body).toBe(200)
    expect(overview.headers['cache-control']).toBe('no-store')
    expect(overview.json().data.creator).toMatchObject({
      monetisationEnabled: false, providerConfigured: false, payoutsEnabled: false,
      balances: [{currency: 'USD', amountMinor: 0}],
    })
    expect(overview.json().data.creator.payoutsReason).toContain('not enabled')
    const creator = await authed(owner.accessToken, 'GET', '/v1/me/finance/creator')
    expect(creator.statusCode, creator.body).toBe(200)
    expect(creator.json().data).toMatchObject({balances: [{currency: 'USD', amountMinor: 0}], payouts: []})

    const settings = await authed(owner.accessToken, 'PUT', '/v1/me/finance/settings',
      {defaultCurrency: 'GBP', businessName: 'A Studio', invoicePrefix: 'AS-'})
    expect(settings.statusCode, settings.body).toBe(200)
    expect(settings.json().data.settings).toMatchObject({defaultCurrency: 'GBP', nextInvoiceNumber: 1})
    // The number counter is not client-settable.
    expect((await authed(owner.accessToken, 'PUT', '/v1/me/finance/settings',
      {invoicePrefix: 'AS-', nextInvoiceNumber: 99})).statusCode).toBe(400)

    const payload = {idempotencyKey: `entry-${runSuffix}`, kind: 'expense', amountMinor: 1250,
      currency: 'GBP', occurredOn: '2026-12-10', title: 'Train', category: 'Travel'}
    const created = await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', payload)
    expect(created.statusCode, created.body).toBe(201)
    const entry = created.json().data.entry
    expect(entry).toMatchObject({kind: 'expense', amountMinor: 1250, manual: true, version: 1, receipt: null})
    expect(entry.id).toMatch(/^fin_/)
    const replay = await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', payload)
    expect(replay.statusCode).toBe(200)
    expect(replay.json().data.entry.id).toBe(entry.id)
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {...payload, amountMinor: 999})).statusCode).toBe(409)
    // Unknown fields and floats never reach the ledger of record.
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {...payload, idempotencyKey: 'x1', balanceMinor: 5})).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {...payload, idempotencyKey: 'x2', amountMinor: 12.5})).statusCode).toBe(400)
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {...payload, idempotencyKey: 'x3', occurredOn: '2026-02-30'})).statusCode).toBe(400)

    const stale = await authed(owner.accessToken, 'PATCH', `/v1/me/finance/entries/${entry.id}`,
      {expectedVersion: 9, kind: 'expense', amountMinor: 1300, currency: 'GBP', occurredOn: '2026-12-10', title: 'Train'})
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.details.entry.version).toBe(1)
    const updated = await authed(owner.accessToken, 'PATCH', `/v1/me/finance/entries/${entry.id}`,
      {expectedVersion: 1, kind: 'expense', amountMinor: 1300, currency: 'GBP', occurredOn: '2026-12-10', title: 'Train'})
    expect(updated.statusCode, updated.body).toBe(200)
    expect(updated.json().data.entry).toMatchObject({amountMinor: 1300, version: 2, category: null})
  })

  it('invoice lifecycle: numbering, frozen sent, payments, overdue, void', async () => {
    const owner = await createVerifiedUser(`fb${runSuffix}`.slice(0, 20), 'Finance B')
    await authed(owner.accessToken, 'PUT', '/v1/me/finance/settings',
      {defaultCurrency: 'GBP', businessName: 'B Studio', taxId: 'GB123', invoicePrefix: 'INV-'})
    const draftBody = {currency: 'GBP', clientName: 'Client One', issueDate: '2026-12-10',
      dueDate: '2026-12-24', taxRateBps: 2000, internalNote: 'chase gently',
      lines: [{description: 'Design', quantityThousandths: 1500, unitPriceMinor: 10_000}]}
    const created = await authed(owner.accessToken, 'POST', '/v1/me/finance/invoices?today=2026-12-10',
      {idempotencyKey: `inv-${runSuffix}`, ...draftBody})
    expect(created.statusCode, created.body).toBe(201)
    const invoice = created.json().data.invoice
    expect(invoice).toMatchObject({number: null, status: 'draft', subtotalMinor: 15_000,
      taxMinor: 3000, totalMinor: 18_000, paidMinor: 0, remainingMinor: 18_000, issuer: null,
      share: {active: false, expiresAt: null}})
    // A client can never set the total, the number, or the status.
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/invoices',
      {...draftBody, totalMinor: 1})).statusCode).toBe(400)
    // No payments on a draft.
    expect((await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/payments`,
      {amountMinor: 1, paidOn: '2026-12-10', method: 'cash'})).statusCode).toBe(409)

    const sent = await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/send?today=2026-12-10`,
      {expectedVersion: 1})
    expect(sent.statusCode, sent.body).toBe(200)
    expect(sent.json().data.invoice).toMatchObject({number: 'INV-0001', status: 'sent', version: 2,
      issuer: {businessName: 'B Studio', businessEmail: null, businessAddress: null, taxId: 'GB123'}})
    // Frozen: no content edit, no delete.
    expect((await authed(owner.accessToken, 'PATCH', `/v1/me/finance/invoices/${invoice.id}`,
      {expectedVersion: 2, ...draftBody, clientName: 'Someone Else'})).statusCode).toBe(409)
    expect((await authed(owner.accessToken, 'DELETE', `/v1/me/finance/invoices/${invoice.id}?expectedVersion=2`)).statusCode).toBe(409)

    const payBody = {idempotencyKey: `pay-${runSuffix}`, amountMinor: 5000, paidOn: '2026-12-12', method: 'bank_transfer'}
    const paid = await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/payments?today=2026-12-12`, payBody)
    expect(paid.statusCode, paid.body).toBe(201)
    expect(paid.json().data.invoice).toMatchObject({status: 'partially_paid', paidMinor: 5000, remainingMinor: 13_000})
    const payReplay = await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/payments?today=2026-12-12`, payBody)
    expect(payReplay.statusCode).toBe(200)
    expect(payReplay.json().data.invoice.paidMinor).toBe(5000)
    // Overdue wins the status; isOverdue keeps the fact either way.
    const late = await authed(owner.accessToken, 'GET', `/v1/me/finance/invoices/${invoice.id}?today=2026-12-25`)
    expect(late.json().data.invoice).toMatchObject({status: 'overdue', isOverdue: true})
    // Overpayment and void-with-live-payment are refused.
    expect((await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/payments`,
      {amountMinor: 13_001, paidOn: '2026-12-12', method: 'cash'})).statusCode).toBe(409)
    const current = late.json().data.invoice
    expect((await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/void`,
      {expectedVersion: current.version})).statusCode).toBe(409)

    // Concurrent payments for the remainder: exactly one lands.
    const races = await Promise.all([0, 1].map(index =>
      authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/payments?today=2026-12-13`,
        {idempotencyKey: `race-${index}-${runSuffix}`, amountMinor: 13_000, paidOn: '2026-12-13', method: 'cash'})))
    expect(races.map(race => race.statusCode).sort()).toEqual([201, 409])
    const settled = await authed(owner.accessToken, 'GET', `/v1/me/finance/invoices/${invoice.id}?today=2027-01-05`)
    expect(settled.json().data.invoice).toMatchObject({status: 'paid', isOverdue: false, remainingMinor: 0})

    // Voiding a payment reopens the balance.
    const paymentId = settled.json().data.invoice.payments.find((p: any) => p.amountMinor === 13_000).id
    const reopened = await authed(owner.accessToken, 'POST',
      `/v1/me/finance/invoices/${invoice.id}/payments/${paymentId}/void?today=2026-12-14`)
    expect(reopened.statusCode, reopened.body).toBe(200)
    expect(reopened.json().data.invoice).toMatchObject({status: 'partially_paid', remainingMinor: 13_000})

    // Concurrent sends take distinct sequential numbers; a voided number
    // is never reused.
    const drafts = []
    for (const name of ['Two', 'Three']) {
      const draft = await authed(owner.accessToken, 'POST', '/v1/me/finance/invoices',
        {...draftBody, clientName: `Client ${name}`})
      drafts.push(draft.json().data.invoice)
    }
    const sends = await Promise.all(drafts.map(draft =>
      authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${draft.id}/send?today=2026-12-10`, {expectedVersion: 1})))
    expect(sends.map(send => send.statusCode)).toEqual([200, 200])
    expect(sends.map(send => send.json().data.invoice.number).sort()).toEqual(['INV-0002', 'INV-0003'])
    const second = sends.map(send => send.json().data.invoice).find((i: any) => i.number === 'INV-0002')
    const voided = await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${second.id}/void`,
      {expectedVersion: second.version})
    expect(voided.json().data.invoice).toMatchObject({status: 'void', number: 'INV-0002'})
    const fourth = await authed(owner.accessToken, 'POST', '/v1/me/finance/invoices', {...draftBody, clientName: 'Client Four'})
    const fourthSent = await authed(owner.accessToken, 'POST',
      `/v1/me/finance/invoices/${fourth.json().data.invoice.id}/send`, {expectedVersion: 1})
    expect(fourthSent.json().data.invoice.number).toBe('INV-0004')

    const overdueList = await authed(owner.accessToken, 'GET', '/v1/me/finance/invoices?status=overdue&today=2026-12-25')
    expect(overdueList.json().data.items.map((i: any) => i.number).sort()).toEqual(['INV-0001', 'INV-0003', 'INV-0004'])
    expect(overdueList.json().data.items[0]).not.toHaveProperty('internalNote')
    expect(overdueList.json().data.items[0].lineCount).toBe(1)
  })

  it('cross-account denial everywhere; acting-as is ignored', async () => {
    const owner = await createVerifiedUser(`fc${runSuffix}`.slice(0, 20), 'Finance C')
    const outsider = await createVerifiedUser(`fd${runSuffix}`.slice(0, 20), 'Finance D')
    const created = await app.inject({method: 'POST', url: '/v1/me/finance/entries',
      headers: {authorization: `Bearer ${owner.accessToken}`, 'x-acting-actor': outsider.actorId},
      payload: {kind: 'income', amountMinor: 4200, currency: 'GBP', occurredOn: '2026-12-01', title: 'Private fee'}})
    expect(created.statusCode, created.body).toBe(201)
    const entry = created.json().data.entry
    const invoice = (await authed(owner.accessToken, 'POST', '/v1/me/finance/invoices',
      {currency: 'GBP', clientName: 'Hidden Client', issueDate: '2026-12-01', dueDate: '2026-12-15',
        lines: [{description: 'Work', quantityThousandths: 1000, unitPriceMinor: 9000}]})).json().data.invoice
    await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/send`, {expectedVersion: 1})

    for (const [method, url, payload] of [
      ['GET', `/v1/me/finance/entries/${entry.id}`, undefined],
      ['PATCH', `/v1/me/finance/entries/${entry.id}`, {expectedVersion: 1, kind: 'income', amountMinor: 1, currency: 'GBP', occurredOn: '2026-12-01', title: 'Hijack'}],
      ['DELETE', `/v1/me/finance/entries/${entry.id}?expectedVersion=1`, undefined],
      ['GET', `/v1/me/finance/invoices/${invoice.id}`, undefined],
      ['POST', `/v1/me/finance/invoices/${invoice.id}/void`, {expectedVersion: 2}],
      ['POST', `/v1/me/finance/invoices/${invoice.id}/payments`, {amountMinor: 1, paidOn: '2026-12-02', method: 'cash'}],
    ] as const) {
      expect((await authed(outsider.accessToken, method, url, payload)).statusCode, url).toBe(404)
    }
    const outsiderActivity = await authed(outsider.accessToken, 'GET', '/v1/me/finance/activity?q=Private')
    expect(outsiderActivity.json().data.items).toEqual([])
    const outsiderExport = await authed(outsider.accessToken, 'GET', '/v1/me/finance/export')
    expect(outsiderExport.body).not.toContain('Hidden Client')
    expect(outsiderExport.json().data.entries).toEqual([])
    // Untouched, and still the owner's despite the acting-as header.
    expect((await authed(owner.accessToken, 'GET', `/v1/me/finance/entries/${entry.id}`)).json().data.entry.amountMinor).toBe(4200)
  })

  it('receipt binding: own ready image/PDF only, unbind frees it', async () => {
    const owner = await createVerifiedUser(`fe${runSuffix}`.slice(0, 20), 'Finance E')
    const outsider = await createVerifiedUser(`ff${runSuffix}`.slice(0, 20), 'Finance F')
    const seedAttachment = async (accountId: string, kind: string, status: string) => {
      const id = `att-${randomUUID()}`
      const now = new Date()
      await db.insertInto('attachments').values({
        attachment_id: id, owner_account_id: accountId, kind: kind as any,
        mime_type: kind === 'pdf' ? 'application/pdf' : 'image/jpeg',
        original_filename: 'receipt.jpg', byte_size: '1234', checksum: null,
        storage_key: `k/${id}`, storage_provider: 'filesystem', status: status as any,
        width: null, height: null, duration_seconds: null, page_count: null,
        thumbnail_key: null, preview_key: null, metadata: sql<unknown>`'{}'::jsonb`,
        attached_at: null, created_at: now, updated_at: now,
      }).execute()
      return id
    }
    const body = (receiptAttachmentId: string) => ({kind: 'expense', amountMinor: 800, currency: 'GBP',
      occurredOn: '2026-12-05', title: 'Hotel', receiptAttachmentId})
    const foreign = await seedAttachment(outsider.accountId, 'image', 'ready')
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', body(foreign))).statusCode).toBe(400)
    const video = await seedAttachment(owner.accountId, 'video', 'ready')
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', body(video))).statusCode).toBe(400)
    const notReady = await seedAttachment(owner.accountId, 'image', 'processing')
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', body(notReady))).statusCode).toBe(409)

    const receipt = await seedAttachment(owner.accountId, 'image', 'ready')
    const created = await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', body(receipt))
    expect(created.statusCode, created.body).toBe(201)
    const entry = created.json().data.entry
    expect(entry.receipt).toMatchObject({attachmentId: receipt, filename: 'receipt.jpg', byteSize: 1234})
    expect(entry.receipt.contentUrl).toContain(`/v1/attachments/${receipt}/content`)
    expect(created.body).not.toContain(`k/${receipt}`)
    // attached_at is what blocks orphan deletion and every other binder.
    const bound = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', receipt).executeTakeFirstOrThrow()
    expect(bound.attached_at).not.toBeNull()
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', body(receipt))).statusCode).toBe(409)
    const receiptsTab = await authed(owner.accessToken, 'GET', '/v1/me/finance/activity?kind=receipts')
    expect(receiptsTab.json().data.items.map((i: any) => i.id)).toEqual([entry.id])

    await authed(owner.accessToken, 'DELETE', `/v1/me/finance/entries/${entry.id}?expectedVersion=1`)
    const freed = await db.selectFrom('attachments').select('attached_at')
      .where('attachment_id', '=', receipt).executeTakeFirstOrThrow()
    expect(freed.attached_at).toBeNull()
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries', body(receipt))).statusCode).toBe(201)
  })

  it('overview, activity and creator: real ledger sums, timezone month, pending excluded', async () => {
    const owner = await createVerifiedUser(`fg${runSuffix}`.slice(0, 20), 'Finance G')
    const fan = await createVerifiedUser(`fh${runSuffix}`.slice(0, 20), 'Finance H')
    await authed(owner.accessToken, 'PUT', '/v1/me/finance/settings', {defaultCurrency: 'GBP', invoicePrefix: 'INV-'})
    await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {kind: 'income', amountMinor: 10_000, currency: 'GBP', occurredOn: '2026-12-05', title: 'Workshop fee'})
    await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {kind: 'expense', amountMinor: 2500, currency: 'GBP', occurredOn: '2026-12-06', title: 'Software'})
    await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {kind: 'expense', amountMinor: 1000, currency: 'EUR', occurredOn: '2026-12-06', title: 'Hotel abroad'})
    const invoice = (await authed(owner.accessToken, 'POST', '/v1/me/finance/invoices',
      {currency: 'GBP', clientName: 'Overview Client', issueDate: '2026-12-01', dueDate: '2026-12-20',
        lines: [{description: 'Work', quantityThousandths: 1000, unitPriceMinor: 10_000}]})).json().data.invoice
    await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/send`, {expectedVersion: 1})
    await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/payments`,
      {amountMinor: 4000, paidOn: '2026-12-07', method: 'bank_transfer', reference: 'REF-1'})

    const ledgerRow = (kind: string, amount: number, at: string, source: string, ref: string, description = 'Creator row') => ({
      entry_id: `entry-${randomUUID()}`, account_id: owner.accountId, entry_kind: kind as any,
      amount_minor: amount, currency: 'USD', description, source,
      source_reference: `${ref}-${runSuffix}`, occurred_at: new Date(at), created_at: new Date(at),
    })
    // 250 November earnings: past the old 200-row settings page on purpose.
    await db.insertInto('greenfield_creator_ledger_entries').values(
      Array.from({length: 250}, (_, index) =>
        ledgerRow('earning', 100, '2026-11-15T12:00:00Z', 'tip', `bulk-${index}`))).execute()
    await db.insertInto('greenfield_creator_ledger_entries').values([
      ledgerRow('earning', 7000, '2026-12-03T12:00:00Z', 'subscription', 'dec-earning', 'Subscription earning'),
      ledgerRow('refund', -500, '2026-12-04T12:00:00Z', 'tip', 'dec-refund'),
      ledgerRow('payout', -20_000, '2026-12-05T12:00:00Z', 'payout', 'dec-payout'),
      ledgerRow('adjustment', 111, '2026-12-05T13:00:00Z', 'payout', 'dec-adjustment'),
      // 23:30 UTC on 30 November is already December in Bucharest.
      ledgerRow('earning', 3000, '2026-11-30T23:30:00Z', 'ad', 'edge-earning'),
    ]).execute()
    const now = new Date()
    await db.insertInto('greenfield_creator_tips').values({
      tip_id: `tip-${randomUUID()}`, sender_account_id: fan.accountId, creator_account_id: owner.accountId,
      amount_minor: 1000, currency: 'USD', message: null, status: 'pending_payment',
      provider: 'stripe', provider_reference: null, created_at: now, updated_at: now,
    }).execute()
    await db.insertInto('greenfield_creator_gifts').values({
      gift_id: `gift-${randomUUID()}`, sender_account_id: fan.accountId, creator_account_id: owner.accountId,
      catalogue_gift_id: 'gift-star', target_kind: 'post', target_id: 'post-1', quantity: 1,
      amount_minor: 1000, currency: 'USD', status: 'pending_payment',
      provider: 'stripe', provider_reference: null, created_at: now, updated_at: now,
    }).execute()

    const creator = await authed(owner.accessToken, 'GET', '/v1/me/finance/creator?limit=5')
    expect(creator.statusCode, creator.body).toBe(200)
    // 25,000 + 7,000 - 500 - 20,000 + 111 + 3,000. Pending is not in it.
    expect(creator.json().data.balances).toEqual([{currency: 'USD', amountMinor: 14_611}])
    expect(creator.json().data.pending.totals).toEqual([{currency: 'USD', expectedShareMinor: 1700, count: 2}])
    expect(creator.json().data.entries.items.every((i: any) => i.source === 'creator_ledger' && !i.manual)).toBe(true)
    // The settings-v2 payouts view reads the same correct sum now.
    const settingsPayouts = await authed(owner.accessToken, 'GET', '/v1/creator/payouts')
    expect(settingsPayouts.json().data.balances).toEqual([{currency: 'USD', amountMinor: 14_611}])
    expect(settingsPayouts.json().data.entries).toHaveLength(200)

    const overview = (await authed(owner.accessToken, 'GET',
      '/v1/me/finance/overview?month=2026-12&timeZone=UTC&today=2026-12-10')).json().data
    const byCurrency = Object.fromEntries(overview.currencies.map((c: any) => [c.currency, c]))
    expect(overview.currencies[0].currency).toBe('GBP')
    expect(byCurrency.GBP).toMatchObject({moneyInMinor: 14_000, moneyOutMinor: 2500,
      inBreakdown: {manualIncomeMinor: 10_000, invoicePaymentsMinor: 4000, creatorEarningsMinor: 0},
      invoicesDue: {count: 1, amountMinor: 6000, overdueCount: 0, overdueAmountMinor: 0}})
    expect(byCurrency.EUR).toMatchObject({moneyInMinor: 0, moneyOutMinor: 1000})
    // A payout moves already-counted earnings; it is never December income.
    expect(byCurrency.USD.inBreakdown.creatorEarningsMinor).toBe(6500)
    expect(byCurrency.USD.moneyInMinor).toBe(6500)
    const bucharest = (await authed(owner.accessToken, 'GET',
      '/v1/me/finance/overview?month=2026-12&timeZone=Europe%2FBucharest&today=2026-12-10')).json().data
    expect(bucharest.currencies.find((c: any) => c.currency === 'USD').inBreakdown.creatorEarningsMinor).toBe(9500)

    const searched = await authed(owner.accessToken, 'GET', '/v1/me/finance/activity?q=Overview%20Client')
    expect(searched.json().data.items).toHaveLength(1)
    expect(searched.json().data.items[0]).toMatchObject({source: 'invoice_payment', amountMinor: 4000, manual: true})
    const expenses = await authed(owner.accessToken, 'GET', '/v1/me/finance/activity?kind=expense&currency=GBP')
    expect(expenses.json().data.items.map((i: any) => i.title)).toEqual(['Software'])
    expect(expenses.json().data.items[0]).toMatchObject({direction: 'out', amountMinor: -2500, occurredAt: null})
    const page1 = (await authed(owner.accessToken, 'GET', '/v1/me/finance/activity?kind=creator&limit=4')).json().data
    const page2 = (await authed(owner.accessToken, 'GET',
      `/v1/me/finance/activity?kind=creator&limit=4&cursor=${encodeURIComponent(page1.nextCursor)}`)).json().data
    expect(page1.items).toHaveLength(4)
    expect(page1.hasMore).toBe(true)
    const seen = [...page1.items, ...page2.items].map((i: any) => i.id)
    expect(new Set(seen).size).toBe(seen.length)
    expect((await authed(owner.accessToken, 'GET', '/v1/me/finance/activity?cursor=rubbish')).statusCode).toBe(400)

    // Account export carries Finance, never a hash.
    const exported = await new AccountExportService(db).getAccountExport(owner.accountId)
    expect(exported.finance.entries).toHaveLength(3)
    expect(exported.finance.invoices).toHaveLength(1)
    expect(JSON.stringify(exported.finance)).not.toContain('token_hash')
    expect(JSON.stringify(exported.finance)).not.toContain('idempotency')
  })

  it('caps hold, and data-delete leaves the creator ledger alone', async () => {
    const owner = await createVerifiedUser(`fi${runSuffix}`.slice(0, 20), 'Finance I')
    await sql`
      INSERT INTO greenfield_finance_entries
        (entry_id, account_id, kind, amount_minor, currency, occurred_on, title)
      SELECT 'fin_cap_' || n, ${owner.accountId}, 'expense', 1, 'GBP', '2026-12-01', 'Cap row'
      FROM generate_series(1, 10000) n
    `.execute(db)
    expect((await authed(owner.accessToken, 'POST', '/v1/me/finance/entries',
      {kind: 'expense', amountMinor: 1, currency: 'GBP', occurredOn: '2026-12-01', title: 'One more'})).statusCode).toBe(409)

    await db.insertInto('greenfield_creator_ledger_entries').values({
      entry_id: `entry-${randomUUID()}`, account_id: owner.accountId, entry_kind: 'earning',
      amount_minor: 5000, currency: 'USD', description: 'Kept earning', source: 'tip',
      source_reference: `kept-${runSuffix}`, occurred_at: new Date(), created_at: new Date(),
    }).execute()
    expect((await authed(owner.accessToken, 'DELETE', '/v1/me/finance/data', {confirmation: 'delete'})).statusCode).toBe(400)
    const deleted = await authed(owner.accessToken, 'DELETE', '/v1/me/finance/data', {confirmation: 'DELETE'})
    expect(deleted.statusCode, deleted.body).toBe(200)
    const exported = (await authed(owner.accessToken, 'GET', '/v1/me/finance/export')).json().data
    expect(exported.entries).toEqual([])
    expect(exported.invoices).toEqual([])
    expect(exported.creatorLedger).toHaveLength(1)
    expect(exported.creatorLedger[0].amountMinor).toBe(5000)
    const audit = await db.selectFrom('audit_events').select('event_type')
      .where('account_id', '=', owner.accountId).where('event_type', '=', 'finance.data-deleted').execute()
    expect(audit).toHaveLength(1)
  })

  it('invoice sharing: token once, hash at rest, allowlist DTO, constant 404', async () => {
    const owner = await createVerifiedUser(`fj${runSuffix}`.slice(0, 20), 'Finance J')
    const outsider = await createVerifiedUser(`fk${runSuffix}`.slice(0, 20), 'Finance K')
    const invoice = (await authed(owner.accessToken, 'POST', '/v1/me/finance/invoices',
      {currency: 'GBP', clientName: 'Shared Client', clientEmail: 'client@example.com',
        clientAddress: '1 Hidden Street', issueDate: '2026-12-01', dueDate: '2099-12-20',
        notes: 'Thank you', internalNote: 'never shared',
        lines: [{description: 'Work', quantityThousandths: 1000, unitPriceMinor: 10_000}]})).json().data.invoice
    // Drafts are unshareable.
    expect((await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/share`, {})).statusCode).toBe(409)
    await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/send`, {expectedVersion: 1})
    expect((await authed(outsider.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/share`, {})).statusCode).toBe(404)

    const created = await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/share`, {expiresInDays: 7})
    expect(created.statusCode, created.body).toBe(201)
    const share = created.json().data
    expect(share.url).toContain('/v1/finance/invoices/share/')
    expect(share.token.length).toBeGreaterThanOrEqual(40)
    const stored = await db.selectFrom('greenfield_finance_invoice_shares').selectAll()
      .where('invoice_id', '=', invoice.id).execute()
    expect(stored).toHaveLength(1)
    expect(stored[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(stored[0]!.token_hash).not.toContain(share.token)
    // The owner DTO says a link is live and never echoes it.
    const owned = await authed(owner.accessToken, 'GET', `/v1/me/finance/invoices/${invoice.id}`)
    expect(owned.json().data.invoice.share.active).toBe(true)
    expect(owned.body).not.toContain(share.token)
    expect(owned.body).not.toContain(stored[0]!.token_hash)

    const publicRead = await app.inject({method: 'GET', url: `/v1/finance/invoices/share/${share.token}`})
    expect(publicRead.statusCode, publicRead.body).toBe(200)
    expect(publicRead.headers['cache-control']).toBe('no-store')
    expect(publicRead.headers['x-robots-tag']).toBe('noindex')
    const dto = publicRead.json().data
    expect(Object.keys(dto).sort()).toEqual(['clientName', 'currency', 'discountMinor', 'dueDate',
      'issueDate', 'issuer', 'lines', 'notes', 'number', 'paidMinor', 'remainingMinor', 'status',
      'subtotalMinor', 'taxMinor', 'taxRateBps', 'totalMinor'])
    expect(dto).toMatchObject({number: 'INV-0001', status: 'sent', totalMinor: 10_000, notes: 'Thank you'})
    expect(Object.keys(dto.lines[0]).sort()).toEqual(
      ['description', 'lineTotalMinor', 'quantityThousandths', 'unitPriceMinor'])
    for (const hidden of ['client@example.com', 'Hidden Street', 'never shared', invoice.id, owner.accountId, share.token]) {
      expect(publicRead.body).not.toContain(hidden)
    }

    // Rotation kills the old link; unknown and rotated are the same 404.
    const rotated = (await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/share`, {})).json().data
    expect(rotated.token).not.toBe(share.token)
    const oldRead = await app.inject({method: 'GET', url: `/v1/finance/invoices/share/${share.token}`})
    const unknownRead = await app.inject({method: 'GET', url: '/v1/finance/invoices/share/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'})
    expect(oldRead.statusCode).toBe(404)
    expect(unknownRead.statusCode).toBe(404)
    expect(oldRead.json().error.message).toBe(unknownRead.json().error.message)
    expect((await app.inject({method: 'GET', url: `/v1/finance/invoices/share/${rotated.token}`})).statusCode).toBe(200)

    // Expiry, then revoke, then void: every end is the same 404.
    await db.updateTable('greenfield_finance_invoice_shares').set({expires_at: new Date(Date.now() - 1000)})
      .where('invoice_id', '=', invoice.id).where('revoked_at', 'is', null).execute()
    expect((await app.inject({method: 'GET', url: `/v1/finance/invoices/share/${rotated.token}`})).statusCode).toBe(404)
    const third = (await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/share`, {})).json().data
    await authed(owner.accessToken, 'DELETE', `/v1/me/finance/invoices/${invoice.id}/share`)
    expect((await app.inject({method: 'GET', url: `/v1/finance/invoices/share/${third.token}`})).statusCode).toBe(404)
    const fourth = (await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/share`, {})).json().data
    const current = (await authed(owner.accessToken, 'GET', `/v1/me/finance/invoices/${invoice.id}`)).json().data.invoice
    await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/void`, {expectedVersion: current.version})
    expect((await app.inject({method: 'GET', url: `/v1/finance/invoices/share/${fourth.token}`})).statusCode).toBe(404)
    expect((await authed(owner.accessToken, 'POST', `/v1/me/finance/invoices/${invoice.id}/share`, {})).statusCode).toBe(409)
  })

  it('find 359: category segments reconcile exactly and filter the ledger', async () => {
    const owner = await createVerifiedUser(`fl${runSuffix}`.slice(0, 20), 'Finance L')
    const outsider = await createVerifiedUser(`fm${runSuffix}`.slice(0, 20), 'Finance M')
    const add = async (token: string, body: Record<string, unknown>) => {
      const response = await authed(token, 'POST', '/v1/me/finance/entries',
        {kind: 'expense', currency: 'GBP', occurredOn: '2026-12-10', ...body})
      expect(response.statusCode, response.body).toBe(201)
      return response.json().data.entry
    }
    await add(owner.accessToken, {amountMinor: 100, title: 'Groceries', category: 'Food'})
    await add(owner.accessToken, {amountMinor: 200, title: 'Market', category: 'Food', occurredOn: '2026-12-31'})
    await add(owner.accessToken, {amountMinor: 300, title: 'Train', category: 'Travel'})
    await add(owner.accessToken, {amountMinor: 300, title: 'Cash'})
    // Case is the person's own text: a distinct segment, not merged away.
    await add(owner.accessToken, {amountMinor: 100, title: 'Snack', category: 'food'})
    await add(owner.accessToken, {amountMinor: 500, title: 'Euros', category: 'Food', currency: 'EUR'})
    // Outside the month, income, and a deleted row are not December spending.
    await add(owner.accessToken, {amountMinor: 999, title: 'January', category: 'Food', occurredOn: '2027-01-01'})
    await add(owner.accessToken, {amountMinor: 700, title: 'Salary', category: 'Work', kind: 'income'})
    const gone = await add(owner.accessToken, {amountMinor: 888, title: 'Deleted', category: 'Food'})
    await authed(owner.accessToken, 'DELETE', `/v1/me/finance/entries/${gone.id}?expectedVersion=1`)
    await add(outsider.accessToken, {amountMinor: 4242, title: 'Not yours', category: 'Food'})

    const response = await authed(owner.accessToken, 'GET', '/v1/me/finance/category-segments?month=2026-12')
    expect(response.statusCode, response.body).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    const data = response.json().data
    expect(data).toMatchObject({month: '2026-12', kind: 'expense', source: 'manual_entries'})
    expect(data.currencies.map((c: any) => c.currency)).toEqual(['EUR', 'GBP'])
    const gbp = data.currencies.find((c: any) => c.currency === 'GBP')
    expect(gbp.totalMinor).toBe(1000)
    expect(gbp.entryCount).toBe(5)
    expect(gbp.segments).toEqual([
      {category: 'Food', totalMinor: 300, entryCount: 2, shareBps: 3000},
      {category: 'Travel', totalMinor: 300, entryCount: 1, shareBps: 3000},
      {category: null, totalMinor: 300, entryCount: 1, shareBps: 3000},
      {category: 'food', totalMinor: 100, entryCount: 1, shareBps: 1000},
    ])
    expect(gbp.segments.reduce((sum: number, s: any) => sum + s.totalMinor, 0)).toBe(gbp.totalMinor)
    expect(gbp.segments.reduce((sum: number, s: any) => sum + s.shareBps, 0)).toBe(10_000)
    // The expense bar is the overview money-out, not a second truth.
    const overview = (await authed(owner.accessToken, 'GET',
      '/v1/me/finance/overview?month=2026-12&today=2026-12-10')).json().data
    expect(overview.currencies.find((c: any) => c.currency === 'GBP').moneyOutMinor).toBe(gbp.totalMinor)

    // A tapped segment filters the ledger to exactly its entries.
    const food = (await authed(owner.accessToken, 'GET',
      '/v1/me/finance/activity?kind=expense&currency=GBP&from=2026-12-01&to=2026-12-31&category=Food')).json().data
    expect(food.items.map((item: any) => item.title).sort()).toEqual(['Groceries', 'Market'])
    expect(food.items.reduce((sum: number, item: any) => sum - item.amountMinor, 0)).toBe(300)
    const uncategorised = (await authed(owner.accessToken, 'GET',
      '/v1/me/finance/activity?kind=expense&currency=GBP&uncategorised=true')).json().data
    expect(uncategorised.items.map((item: any) => item.title)).toEqual(['Cash'])
    expect((await authed(owner.accessToken, 'GET',
      '/v1/me/finance/activity?category=Food&uncategorised=true')).statusCode).toBe(400)

    // Income segments are manual income only, said on the wire.
    const income = (await authed(owner.accessToken, 'GET',
      '/v1/me/finance/category-segments?month=2026-12&kind=income&currency=GBP')).json().data
    expect(income.source).toBe('manual_entries')
    expect(income.currencies).toEqual([{currency: 'GBP', totalMinor: 700, entryCount: 1,
      segments: [{category: 'Work', totalMinor: 700, entryCount: 1, shareBps: 10_000}]}])
    // Honest empties: a named currency is one zero bucket, an empty month [].
    expect((await authed(owner.accessToken, 'GET',
      '/v1/me/finance/category-segments?month=2026-11&currency=GBP')).json().data.currencies)
      .toEqual([{currency: 'GBP', totalMinor: 0, entryCount: 0, segments: []}])
    expect((await authed(owner.accessToken, 'GET',
      '/v1/me/finance/category-segments?month=2026-11')).json().data.currencies).toEqual([])
    expect((await authed(owner.accessToken, 'GET',
      '/v1/me/finance/category-segments?month=2026-13')).statusCode).toBe(400)
    expect((await app.inject({method: 'GET', url: '/v1/me/finance/category-segments'})).statusCode).toBe(401)
    // The outsider sees only their own spending.
    const theirs = (await authed(outsider.accessToken, 'GET',
      '/v1/me/finance/category-segments?month=2026-12&currency=GBP')).json().data
    expect(theirs.currencies[0].totalMinor).toBe(4242)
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
    const accountId = account.json().data.accountId as string
    const actor = await db.selectFrom('actors').select('id').where('account_id', '=', accountId).executeTakeFirstOrThrow()
    return {accountId, actorId: actor.id, accessToken, handle}
  }

  async function authed(accessToken: string, method: string, url: string, payload?: unknown) {
    return app.inject({method: method as any, url, headers: {authorization: `Bearer ${accessToken}`},
      ...(payload === undefined ? {} : {payload})})
  }
})
