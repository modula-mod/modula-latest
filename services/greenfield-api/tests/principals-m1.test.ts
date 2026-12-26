import {readFile, rm} from 'node:fs/promises'

import {isPrincipalId, mintPrincipalId, parsePrincipalId} from '@modula/greenfield-identity'
import {sql} from 'kysely'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {backfillPrincipals, validatePrincipals} from '../src/accounts/principals.js'
import {createServer} from '../src/app/create-server.js'
import {loadConfig} from '../src/config/env.js'
import {migrateUp} from '../src/database/migrate.js'

const databaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeIfDb = databaseUrl ? describe : describe.skip

describe('GreenField principal format (frozen 2026-12-14)', () => {
  it('mints gf-principal:<uuidv7> and rejects every near miss', () => {
    const minted = mintPrincipalId()
    expect(minted).toMatch(/^gf-principal:[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(parsePrincipalId(minted)).toBe(minted)
    expect(isPrincipalId(minted.slice('gf-principal:'.length))).toBe(false)
    expect(isPrincipalId(minted.toUpperCase())).toBe(false)
    // UUIDv4 core, wrong variant, and a bare account-style id all reject.
    expect(isPrincipalId('gf-principal:6e13fae5-fb4c-43b7-a01c-71e8234d1815')).toBe(false)
    expect(isPrincipalId('gf-principal:0190a1b2-c3d4-7e5f-0617-28394a5b6c7d')).toBe(false)
    expect(isPrincipalId('gf-node:0190a1b2-c3d4-7e5f-8617-28394a5b6c7d')).toBe(false)
  })

  it('mints distinct values that are not derived from an account id', () => {
    const values = new Set(Array.from({length: 500}, () => mintPrincipalId()))
    expect(values.size).toBe(500)
    // Same millisecond, same inputs (none): still independent randomness.
    expect(mintPrincipalId(1_700_000_000_000)).not.toBe(mintPrincipalId(1_700_000_000_000))
  })
})

/**
 * M1 principals (migration 192) on disposable Postgres: registration
 * dual-write with no API leak, expand-only nullable column, idempotent
 * batched backfill under concurrency and forced mint collisions, database
 * immutability, and deletion tombstoning that can never be recycled.
 * No delegation, no node identity, no production data.
 */
describeIfDb('GreenField M1 principals (migration 192)', () => {
  let app: Awaited<ReturnType<typeof createServer>>['app']
  let db: Awaited<ReturnType<typeof createServer>>['db']
  let suffix = ''
  const mediaRoot = `/tmp/modula-principals-${process.pid}`

  beforeAll(async () => {
    process.env.NODE_ENV = 'test'
    process.env.MODULA_ENVIRONMENT = 'development'
    process.env.MODULA_TEST_INBAND_AUTH_TOKENS = '1'
    process.env.MODULA_API_HOST = '127.0.0.1'
    process.env.MODULA_API_PORT = '4049'
    process.env.MODULA_PUBLIC_API_URL = 'http://127.0.0.1:4049'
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
    suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  })

  afterAll(async () => {
    await app?.close()
    await db?.destroy()
    await rm(mediaRoot, {recursive: true, force: true})
  })

  async function legacyAccount(label: string, status: 'active' | 'pendingVerification' | 'deleted' = 'active') {
    const accountId = `principal-legacy-${label}-${suffix}`
    const now = new Date()
    await db.insertInto('greenfield_accounts')
      .values({account_id: accountId, primary_handle: `pl${label}${suffix}`.slice(0, 30), status, created_at: now, updated_at: now})
      .execute()
    return accountId
  }

  async function row(accountId: string) {
    return db.selectFrom('greenfield_accounts')
      .select(['account_id', 'status', 'principal_id', 'principal_tombstoned_at'])
      .where('account_id', '=', accountId)
      .executeTakeFirstOrThrow()
  }

  it('is expand-only: schema 193, nullable unique column, format enforced', async () => {
    const version = await db.selectFrom('schema_metadata').select('value')
      .where('key', '=', 'schema_version').executeTakeFirstOrThrow()
    expect(version.value).toBe('193')
    const columns = await sql<{column_name: string; is_nullable: string}>`
      SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_name = 'greenfield_accounts'
        AND column_name IN ('principal_id', 'principal_tombstoned_at')
      ORDER BY column_name
    `.execute(db)
    expect(columns.rows).toEqual([
      {column_name: 'principal_id', is_nullable: 'YES'},
      {column_name: 'principal_tombstoned_at', is_nullable: 'YES'},
    ])
    const bad = `principal-bad-${suffix}`
    await expect(db.insertInto('greenfield_accounts').values({
      account_id: bad, primary_handle: `bad${suffix}`.slice(0, 30), status: 'active',
      principal_id: 'gf-principal:not-a-uuidv7', created_at: new Date(), updated_at: new Date(),
    }).execute()).rejects.toThrow(/principal_id_format/)
    await expect(db.insertInto('greenfield_accounts').values({
      account_id: bad, primary_handle: `bad${suffix}`.slice(0, 30), status: 'active',
      principal_tombstoned_at: new Date(), created_at: new Date(), updated_at: new Date(),
    }).execute()).rejects.toThrow(/tombstone_needs_principal/)
  })

  it('registration dual-writes a principal and no response leaks it', async () => {
    const handle = `pm${suffix}`.slice(0, 20)
    const register = await app.inject({method: 'POST', url: '/v1/accounts/register',
      payload: {email: `${handle}@example.com`, password: 'secure-pass-word-1', handle,
        displayName: 'Principal M1', acceptedTerms: true, inviteCode: 'test-invite'}})
    expect(register.statusCode, register.body).toBe(201)
    expect(register.body).not.toContain('gf-principal:')
    expect(register.body).not.toContain('principal')
    const verified = await app.inject({method: 'POST', url: '/v1/accounts/verify-email',
      payload: {token: register.json().data.verificationToken}})
    expect(verified.statusCode, verified.body).toBe(200)
    expect(verified.body).not.toContain('gf-principal:')
    const accountId = (await db.selectFrom('greenfield_accounts').select('account_id')
      .where('primary_handle', '=', handle).executeTakeFirstOrThrow()).account_id
    const stored = await row(accountId)
    expect(isPrincipalId(stored.principal_id)).toBe(true)
    expect(stored.principal_id).not.toContain(accountId)
    expect(stored.principal_tombstoned_at).toBeNull()

    const session = await app.inject({method: 'POST', url: '/v1/sessions',
      payload: {email: `${handle}@example.com`, password: 'secure-pass-word-1'}})
    expect([200, 201]).toContain(session.statusCode)
    const me = await app.inject({method: 'GET', url: '/v1/accounts/me',
      headers: {authorization: `Bearer ${session.json().data.accessToken}`}})
    expect(me.statusCode, me.body).toBe(200)
    expect(me.body).not.toContain('gf-principal:')
    expect(me.body).not.toContain('principal')
  })

  it('backfill is dry-run safe, batched, tombstones deleted history, rerun is a no-op', async () => {
    const active = await legacyAccount('a')
    const pending = await legacyAccount('p', 'pendingVerification')
    const deleted = await legacyAccount('d', 'deleted')

    const dry = await backfillPrincipals(db, {apply: false, batchSize: 2})
    expect(dry.assigned).toBe(0)
    expect(dry.wouldAssign).toBeGreaterThanOrEqual(3)
    expect((await row(active)).principal_id).toBeNull()

    const applied = await backfillPrincipals(db, {apply: true, batchSize: 2})
    expect(applied.assigned).toBeGreaterThanOrEqual(3)
    expect(applied.after.missing).toBe(0)
    expect(applied.after.distinctPrincipals).toBe(applied.after.withPrincipal)
    expect(applied.after.invalidFormat).toBe(0)
    expect(applied.after.deletedWithoutTombstone).toBe(0)
    const first = [await row(active), await row(pending), await row(deleted)]
    for (const stored of first) expect(isPrincipalId(stored.principal_id)).toBe(true)
    expect(new Set(first.map(stored => stored.principal_id)).size).toBe(3)
    expect(first[2]!.principal_tombstoned_at).not.toBeNull()

    const rerun = await backfillPrincipals(db, {apply: true, batchSize: 2})
    expect(rerun).toMatchObject({assigned: 0, batches: 0, wouldAssign: 0})
    expect([await row(active), await row(pending), await row(deleted)]).toEqual(first)
  })

  it('concurrent runners partition the work and never double-assign', async () => {
    const ids = await Promise.all(
      Array.from({length: 12}, (_, index) => legacyAccount(`c${index}`)))
    const [one, two] = await Promise.all([
      backfillPrincipals(db, {apply: true, batchSize: 3}),
      backfillPrincipals(db, {apply: true, batchSize: 3}),
    ])
    expect(one.assigned + two.assigned).toBe(12)
    const rows = await Promise.all(ids.map(row))
    expect(new Set(rows.map(stored => stored.principal_id)).size).toBe(12)
    for (const stored of rows) expect(isPrincipalId(stored.principal_id)).toBe(true)
    expect((await validatePrincipals(db)).missing).toBe(0)
  })

  it('a colliding mint is discarded and re-minted, never reused', async () => {
    const taken = (await row(`principal-legacy-a-${suffix}`)).principal_id!
    const target = await legacyAccount('x')
    const other = await legacyAccount('y')
    const queue = [taken, taken]
    const summary = await backfillPrincipals(db, {
      apply: true, batchSize: 10,
      mint: () => queue.shift() ?? mintPrincipalId(),
    })
    expect(summary.assigned).toBe(2)
    const rows = [await row(target), await row(other)]
    expect(rows.map(stored => stored.principal_id)).not.toContain(taken)
    expect(new Set(rows.map(stored => stored.principal_id)).size).toBe(2)
  })

  it('an assigned principal is immutable and deletion tombstones it forever', async () => {
    const accountId = `principal-legacy-a-${suffix}`
    const before = await row(accountId)
    await expect(db.updateTable('greenfield_accounts')
      .set({principal_id: mintPrincipalId()}).where('account_id', '=', accountId).execute())
      .rejects.toThrow(/immutable/)
    await expect(db.updateTable('greenfield_accounts')
      .set({principal_id: null}).where('account_id', '=', accountId).execute())
      .rejects.toThrow(/immutable/)
    // The unique constraint refuses recycling even before deletion.
    await expect(db.insertInto('greenfield_accounts').values({
      account_id: `principal-clone-${suffix}`, primary_handle: `clone${suffix}`.slice(0, 30),
      status: 'active', principal_id: before.principal_id,
      created_at: new Date(), updated_at: new Date(),
    }).execute()).rejects.toThrow(/principal_id_unique/)

    // The exact write account-data deletion performs.
    await db.updateTable('greenfield_accounts')
      .set({status: 'deleted', updated_at: new Date()})
      .where('account_id', '=', accountId).execute()
    const deleted = await row(accountId)
    expect(deleted.principal_id).toBe(before.principal_id)
    expect(deleted.principal_tombstoned_at).not.toBeNull()
    // Rehearse the exact down file within a disposable transaction, even if a later migration exists.
    const rollback = await readFile(new URL('../migrations/192_greenfield_principals.down.sql', import.meta.url), 'utf8')
    await expect(db.transaction().execute(async trx => {
      await sql.raw(rollback).execute(trx)
      throw new Error('Assigned principal rollback unexpectedly succeeded')
    })).rejects.toThrow(/Cannot remove assigned or tombstoned principals/)
    expect((await row(accountId)).principal_id).toBe(before.principal_id)
    await expect(db.updateTable('greenfield_accounts')
      .set({principal_tombstoned_at: null}).where('account_id', '=', accountId).execute())
      .rejects.toThrow(/immutable/)
    await expect(db.insertInto('greenfield_accounts').values({
      account_id: `principal-clone2-${suffix}`, primary_handle: `clon2${suffix}`.slice(0, 30),
      status: 'active', principal_id: before.principal_id,
      created_at: new Date(), updated_at: new Date(),
    }).execute()).rejects.toThrow(/principal_id_unique/)
  })
})
