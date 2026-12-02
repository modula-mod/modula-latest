import {createHash, randomBytes, randomUUID} from 'node:crypto'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {sql} from 'kysely'
import {migrateUp} from '../../greenfield-api/src/database/migrate.js'
import type {WorkerConfig} from '../src/config.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'
import {
  MAIL_LEASE_STALE_AFTER_MS_DEFAULT,
  MAIL_REQUEST_LEASE_EXPIRED_CODE,
  reapExpiredMailIdentityRequestLeases,
  reapExpiredMailJobLeases,
} from '../src/mail/lease-reaper.js'
import {handleMailIdentityProvision} from '../src/mail/provisioner.js'

// Lease reaper for the mail tables, which carry no `lease_expires_at`
// column: a `leased` identity request (or `sending` mail job) whose only age
// signal (`updated_at` / `sending_at`) goes stale must be revived, or the
// request stays `leased` forever, the identity stays `provisioning`
// forever, and the background job dead-letters around it. Live Postgres, no
// SMTP and no provider: reaping is pure row state, and the re-claim check
// runs the dry-run provisioner. Staleness is driven by seeded timestamps
// against an explicit `now`, not by wall-clock sleeps.

const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe.sequential : describe.skip

const NOW = new Date('2026-12-02T12:00:00.000Z')
// 120 s old: stale at the 60 s default. 30 s old: fresh at the default.
const STALE_AT = new Date(NOW.getTime() - 120_000)
const FRESH_AT = new Date(NOW.getTime() - 30_000)

type RequestType = 'provision' | 'adopt' | 'suspend' | 'resume' | 'forward' | 'release'
type RequestState = 'queued' | 'leased' | 'completed' | 'failed' | 'cancelled'
type MailJobStatus = 'queued' | 'sending' | 'sent' | 'retrying' | 'failed' | 'dead-letter'

describeLive('mail lease reaper (live Postgres, no provider)', () => {
  let db: ModulaWorkerDb
  let config: WorkerConfig
  const accountIds: string[] = []
  const identityIds: string[] = []
  const requestIds: string[] = []
  const mailJobIds: string[] = []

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

  async function seedIdentity(accountId: string, state: 'queued' | 'provisioning' | 'active'): Promise<string> {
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
    updatedAt: Date,
    attemptCount = 1,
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
        attempt_count: attemptCount,
        maximum_attempts: 3,
        last_error_code: null,
        last_error_message: null,
        created_at: updatedAt,
        updated_at: updatedAt,
        completed_at: state === 'completed' ? updatedAt : null,
        failed_at: null,
      })
      .execute()
    requestIds.push(requestId)
    return requestId
  }

  async function seedJob(status: MailJobStatus, sendingAt: Date | null, attemptCount = 1, maximumAttempts = 3): Promise<string> {
    const mailJobId = `mail-${randomUUID()}`
    const recipient = 'friend@example.com'
    await db
      .insertInto('greenfield_mail_jobs')
      .values({
        mail_job_id: mailJobId,
        template_id: 'welcome',
        recipient_account_id: null,
        recipient_address: recipient,
        recipient_hash: createHash('sha256').update(recipient).digest('hex'),
        recipient_domain: 'example.com',
        recipient_safe: 'fr***@example.com',
        locale: 'en',
        variables: sql`${JSON.stringify({})}::jsonb`,
        subject: 'Hello',
        text_body: 'Hi there',
        html_body: '',
        status,
        attempt_count: attemptCount,
        maximum_attempts: maximumAttempts,
        provider_message_id: null,
        failure_category: null,
        failure_message: null,
        correlation_id: null,
        sender_account_id: null,
        sender_mail_identity_id: null,
        inmail_conversation_id: null,
        inmail_message_id: null,
        available_at: NOW,
        queued_at: NOW,
        sending_at: sendingAt,
        sent_at: status === 'sent' ? NOW : null,
        failed_at: null,
        dead_lettered_at: status === 'dead-letter' ? NOW : null,
        created_at: NOW,
        updated_at: NOW,
      })
      .execute()
    mailJobIds.push(mailJobId)
    return mailJobId
  }

  async function requestRow(requestId: string) {
    return db.selectFrom('greenfield_mail_identity_requests').selectAll().where('request_id', '=', requestId).executeTakeFirstOrThrow()
  }

  async function identityRow(mailIdentityId: string) {
    return db.selectFrom('greenfield_mail_identities').selectAll().where('mail_identity_id', '=', mailIdentityId).executeTakeFirstOrThrow()
  }

  async function jobRow(mailJobId: string) {
    return db.selectFrom('greenfield_mail_jobs').selectAll().where('mail_job_id', '=', mailJobId).executeTakeFirstOrThrow()
  }

  async function leaseExpiredEvents(mailIdentityId: string) {
    return db
      .selectFrom('greenfield_mail_identity_events')
      .selectAll()
      .where('mail_identity_id', '=', mailIdentityId)
      .where('event_type', '=', 'mail_identity.request_lease_expired')
      .execute()
  }

  beforeAll(async () => {
    await migrateUp(testDatabaseUrl as string)
    db = createDb(testDatabaseUrl as string)
    config = {
      mediaRoot: '/tmp',
      mailProvisionerMode: 'dry-run',
      mailDomain: 'modula.digital',
      mailDefaultQuotaBytes: 1_073_741_824,
      mailboxCredentialKeysByVersion: new Map([[1, randomBytes(32)]]),
    } as WorkerConfig
  })

  afterAll(async () => {
    if (db) {
      await db.deleteFrom('greenfield_mail_identity_events').where('mail_identity_id', 'in', identityIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mail_identity_requests').where('request_id', 'in', requestIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mail_jobs').where('mail_job_id', 'in', mailJobIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_mail_identities').where('mail_identity_id', 'in', identityIds).execute().catch(() => undefined)
      await db.deleteFrom('greenfield_accounts').where('account_id', 'in', accountIds).execute().catch(() => undefined)
      await db.destroy()
    }
  })

  it('a stale leased provision request is reaped and the dry-run re-claim completes it', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'provisioning')
    const requestId = await seedRequest(mailIdentityId, accountId, 'provision', 'leased', STALE_AT)

    const reaped = await reapExpiredMailIdentityRequestLeases(db, MAIL_LEASE_STALE_AFTER_MS_DEFAULT, NOW)
    expect(reaped).toBe(1)

    const row = await requestRow(requestId)
    expect(row.state).toBe('failed')
    expect(row.last_error_code).toBe(MAIL_REQUEST_LEASE_EXPIRED_CODE)
    expect(row.failed_at).toEqual(NOW)

    const identity = await identityRow(mailIdentityId)
    expect(identity.state).toBe('failed')
    expect(identity.retry_count).toBe(1)
    expect(identity.last_error_code).toBe(MAIL_REQUEST_LEASE_EXPIRED_CODE)
    expect(identity.failed_at).toEqual(NOW)

    const events = await leaseExpiredEvents(mailIdentityId)
    expect(events).toHaveLength(1)
    expect(events[0].service_actor).toBe('modula-mail-lease-reaper')

    // The reaped-to-`failed` request is claimable again: the retry loop's
    // re-dispatch completes the provision instead of dead-lettering.
    await handleMailIdentityProvision(db, config, {requestId})
    expect((await requestRow(requestId)).state).toBe('completed')
    expect((await identityRow(mailIdentityId)).state).toBe('active')
  })

  it('a fresh leased request is untouched', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'provisioning')
    const requestId = await seedRequest(mailIdentityId, accountId, 'provision', 'leased', FRESH_AT)

    expect(await reapExpiredMailIdentityRequestLeases(db, MAIL_LEASE_STALE_AFTER_MS_DEFAULT, NOW)).toBe(0)
    expect((await requestRow(requestId)).state).toBe('leased')
    expect((await identityRow(mailIdentityId)).state).toBe('provisioning')
    expect(await leaseExpiredEvents(mailIdentityId)).toHaveLength(0)
  })

  it('completed and cancelled requests are untouched even when stale', async () => {
    // One active identity per account (greenfield_mail_identities_account_active_unique),
    // so the two identities need separate accounts.
    const completedAccountId = await seedAccount()
    const completedIdentityId = await seedIdentity(completedAccountId, 'active')
    const completedId = await seedRequest(completedIdentityId, completedAccountId, 'provision', 'completed', STALE_AT)
    const cancelledAccountId = await seedAccount()
    const cancelledIdentityId = await seedIdentity(cancelledAccountId, 'active')
    const cancelledId = await seedRequest(cancelledIdentityId, cancelledAccountId, 'forward', 'cancelled', STALE_AT)

    expect(await reapExpiredMailIdentityRequestLeases(db, MAIL_LEASE_STALE_AFTER_MS_DEFAULT, NOW)).toBe(0)
    expect((await requestRow(completedId)).state).toBe('completed')
    expect((await requestRow(cancelledId)).state).toBe('cancelled')
  })

  it('a stale leased forward request fails the request but leaves the active identity alone', async () => {
    const accountId = await seedAccount()
    const mailIdentityId = await seedIdentity(accountId, 'active')
    const requestId = await seedRequest(mailIdentityId, accountId, 'forward', 'leased', STALE_AT)

    expect(await reapExpiredMailIdentityRequestLeases(db, MAIL_LEASE_STALE_AFTER_MS_DEFAULT, NOW)).toBe(1)
    const row = await requestRow(requestId)
    expect(row.state).toBe('failed')
    expect(row.last_error_code).toBe(MAIL_REQUEST_LEASE_EXPIRED_CODE)
    const identity = await identityRow(mailIdentityId)
    expect(identity.state).toBe('active')
    expect(identity.retry_count).toBe(0)
    expect(identity.failed_at).toBeNull()
    expect(await leaseExpiredEvents(mailIdentityId)).toHaveLength(1)
  })

  it('a stale sending mail job goes back to retrying', async () => {
    const mailJobId = await seedJob('sending', STALE_AT, 1, 3)

    expect(await reapExpiredMailJobLeases(db, MAIL_LEASE_STALE_AFTER_MS_DEFAULT, NOW)).toBe(1)
    const row = await jobRow(mailJobId)
    expect(row.status).toBe('retrying')
    expect(row.failure_category).toBe('temporary')
    expect(row.failure_message).toBe('Mail job lease expired before completion')
    expect(row.failed_at).toEqual(NOW)
    expect(row.dead_lettered_at).toBeNull()
  })

  it('a stale sending mail job at its attempt limit dead-letters', async () => {
    const mailJobId = await seedJob('sending', STALE_AT, 3, 3)

    expect(await reapExpiredMailJobLeases(db, MAIL_LEASE_STALE_AFTER_MS_DEFAULT, NOW)).toBe(1)
    const row = await jobRow(mailJobId)
    expect(row.status).toBe('dead-letter')
    expect(row.failure_category).toBe('temporary')
    expect(row.dead_lettered_at).toEqual(NOW)
  })

  it('fresh sending and sent mail jobs are untouched', async () => {
    const freshId = await seedJob('sending', FRESH_AT, 1, 3)
    const sentId = await seedJob('sent', NOW, 1, 3)

    expect(await reapExpiredMailJobLeases(db, MAIL_LEASE_STALE_AFTER_MS_DEFAULT, NOW)).toBe(0)
    expect((await jobRow(freshId)).status).toBe('sending')
    expect((await jobRow(sentId)).status).toBe('sent')
  })
})
