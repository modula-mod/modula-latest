import {randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import type {WorkerConfig} from '../src/config.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {PermanentJobError, TransientJobError} from '../src/jobs/errors.js'
import {handleMailIdentityForward, handleMailIdentityProvision} from '../src/mail/provisioner.js'

// Regression test for the provisioner twin of the 2026-12-01 stranded-mail
// incident (PR #293 fixed the mail.deliver side): a provisioner dispatch
// whose claim misses (the identity request is already `leased` under
// another attempt) used to return null, so provision()/forward()/
// completeUnsupportedProviderRequest() returned silently, the framework
// marked the dispatch SUCCEEDED, and the request was never processed.
// The claim must throw a transient error instead, so the dispatch retries
// (and eventually dead-letters visibly) — while already-completed /
// cancelled requests stay a silent no-op, and a missing request still
// fails permanent. Live Postgres, no SMTP and no provider: the claim
// happens before any provider call. The request state space is exactly
// five values (migration 034), and all five are covered here.

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe.sequential : describe.skip

const NOW = new Date('2026-12-01T12:00:00.000Z')

type RequestType = 'provision' | 'adopt' | 'suspend' | 'resume' | 'forward' | 'release'
type RequestState = 'queued' | 'leased' | 'completed' | 'failed' | 'cancelled'

describeLive('mail provisioner claim-miss (live Postgres, no provider)', () => {
  let db: ModulaWorkerDb
  let config: WorkerConfig
  const accountIds: string[] = []
  const identityIds: string[] = []
  const requestIds: string[] = []

  async function seedAccount(): Promise<string> {
    const accountId = `acct-${randomUUID()}`
    await db
      .insertInto('greenfield_accounts')
      .values({
        account_id: accountId,
        primary_handle: `test${randomUUID().replaceAll('-', '').slice(0, 12)}`,
        status: 'active',
        is_test_account: true,
        created_at: NOW,
        updated_at: NOW,
      } as never)
      .execute()
    accountIds.push(accountId)
    return accountId
  }

  async function seedIdentity(accountId: string, state: 'queued' | 'active'): Promise<string> {
    const mailIdentityId = `mailid-${randomUUID()}`
    const localPart = `test${randomUUID().replaceAll('-', '').slice(0, 10)}`
    await db
      .insertInto('greenfield_mail_identities')
      .values({
        mail_identity_id: mailIdentityId,
        account_id: accountId,
        contact_identity_id: null,
        local_part: localPart,
        domain: 'modula.digital',
        address: `${localPart}@modula.digital`,
        state,
        provider: 'hestia',
        provider_reference: null,
        forwarding_enabled: false,
        forwarding_destination: null,
        forwarding_destination_hash: null,
        keep_local_copy: true,
        quota_bytes: 1_073_741_824,
        storage_used_bytes: 0,
        retry_count: 0,
        last_error_code: null,
        last_error_message: null,
        adopted_at: null,
        provisioned_at: null,
        activated_at: null,
        suspended_at: null,
        resumed_at: null,
        released_at: null,
        failed_at: null,
        created_at: NOW,
        updated_at: NOW,
      })
      .execute()
    identityIds.push(mailIdentityId)
    return mailIdentityId
  }

  async function seedRequest(
    mailIdentityId: string,
    accountId: string,
    requestType: RequestType,
    state: RequestState,
  ): Promise<string> {
    const requestId = `mailreq-${randomUUID()}`
    await db
      .insertInto('greenfield_mail_identity_requests')
      .values({
        request_id: requestId,
        mail_identity_id: mailIdentityId,
        account_id: accountId,
        request_type: requestType,
        state,
        idempotency_key: `idem-${randomUUID()}`,
        provider: 'hestia',
        payload: sql`${JSON.stringify({})}::jsonb`,
        requested_by_account_id: null,
        service_actor: null,
        operator_intent: false,
        attempt_count: 1,
        maximum_attempts: 3,
        last_error_code: null,
        last_error_message: null,
        created_at: NOW,
        updated_at: NOW,
        completed_at: state === 'completed' ? NOW : null,
        failed_at: null,
      })
      .execute()
    requestIds.push(requestId)
    return requestId
  }

  async function requestRow(requestId: string) {
    return db
      .selectFrom('greenfield_mail_identity_requests')
      .selectAll()
      .where('request_id', '=', requestId)
      .executeTakeFirstOrThrow()
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    config = {mediaRoot: '/tmp', mailProvisionerMode: 'dry-run'} as WorkerConfig
  })

  afterAll(async () => {
    if (db) {
      await db.deleteFrom('greenfield_mail_identity_requests').where('request_id', 'in', requestIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mail_identities').where('mail_identity_id', 'in', identityIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_accounts').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.destroy()
    }
  })

  it('a claim-miss on a leased provision request throws transient instead of silently succeeding', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'queued')
    const requestId = await seedRequest(mailIdentityId, accountId, 'provision', 'leased')
    let caught: unknown
    try {
      await handleMailIdentityProvision(db, config, {requestId})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TransientJobError)
    expect((caught as TransientJobError).code).toBe('MAIL_REQUEST_ALREADY_IN_PROGRESS')
    const row = await requestRow(requestId)
    expect(row.state).toBe('leased')
    expect(row.attempt_count).toBe(1)
  })

  it('a claim-miss on a leased forward request throws transient instead of silently succeeding', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'active')
    const requestId = await seedRequest(mailIdentityId, accountId, 'forward', 'leased')
    let caught: unknown
    try {
      await handleMailIdentityForward(db, config, {requestId})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TransientJobError)
    expect((caught as TransientJobError).code).toBe('MAIL_REQUEST_ALREADY_IN_PROGRESS')
    const row = await requestRow(requestId)
    expect(row.state).toBe('leased')
    expect(row.attempt_count).toBe(1)
  })

  it('a claim-miss on a completed request is a silent no-op', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'queued')
    const requestId = await seedRequest(mailIdentityId, accountId, 'provision', 'completed')
    await handleMailIdentityProvision(db, config, {requestId})
    const row = await requestRow(requestId)
    expect(row.state).toBe('completed')
    expect(row.attempt_count).toBe(1)
  })

  it('a claim-miss on a cancelled request is a silent no-op', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'active')
    const requestId = await seedRequest(mailIdentityId, accountId, 'forward', 'cancelled')
    await handleMailIdentityForward(db, config, {requestId})
    const row = await requestRow(requestId)
    expect(row.state).toBe('cancelled')
    expect(row.attempt_count).toBe(1)
  })

  it('a missing request still fails permanent (existing behaviour)', async () => {
    let caught: unknown
    try {
      await handleMailIdentityProvision(db, config, {requestId: `mailreq-${randomUUID()}`})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PermanentJobError)
    expect((caught as PermanentJobError).code).toBe('MAIL_REQUEST_NOT_FOUND')
  })

  it('a claim-miss on a claimable request of the wrong type fails permanent, not transient', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'queued')
    // The row is `queued` (claimable) but its type is `forward`; a provision
    // dispatch can never claim it, so no retry will help.
    const requestId = await seedRequest(mailIdentityId, accountId, 'forward', 'queued')
    let caught: unknown
    try {
      await handleMailIdentityProvision(db, config, {requestId})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PermanentJobError)
    expect((caught as PermanentJobError).code).toBe('VALIDATION_FAILED')
    const row = await requestRow(requestId)
    expect(row.state).toBe('queued')
    expect(row.attempt_count).toBe(1)
  })
})
