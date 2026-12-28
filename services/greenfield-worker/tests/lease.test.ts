import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {claimNextJob, completeJob, deadLetterJob, markJobRunning, reapExpiredLeases, scheduleRetry} from '../src/jobs/claim.js'
import {createDb, type ModulaWorkerDb} from '../src/database.js'

describe('lease exclusivity', () => {
  it('uses SKIP LOCKED claim SQL', () => {
    const src = readFileSync(new URL('../src/jobs/claim.ts', import.meta.url), 'utf8')
    expect(src).toContain('FOR UPDATE SKIP LOCKED')
    expect(src).toContain("status = 'LEASED'")
    expect(src).toContain("dispatch_mode = 'GREENFIELD_WORKER'")
  })
})

// These tests only run when a live preview/test database is configured. They are skipped
// (not failed) otherwise so `pnpm test` stays hermetic in CI without a database.
const testDatabaseUrl = process.env.MODULA_TEST_DATABASE_URL
const describeLive = testDatabaseUrl ? describe : describe.skip

describeLive('lease exclusivity (live database)', () => {
  let db: ModulaWorkerDb
  const jobIds: string[] = []
  // Isolate claims from leftover QUEUED jobs (e.g. gf-ops-01c-* from lease-renewal).
  const jobPrefix = 'test-lease-'
  const claim = (workerId: string, leaseDurationMs: number) =>
    claimNextJob(db, workerId, leaseDurationMs, {idPrefix: jobPrefix})

  beforeAll(async () => {
    db = createDb(testDatabaseUrl as string)
  })

  afterAll(async () => {
    if (jobIds.length > 0) {
      await db.deleteFrom('job_failures').where('job_id', 'in', jobIds).execute()
      await db.deleteFrom('background_jobs').where('id', 'in', jobIds).execute()
    }
    await db.destroy()
  })

  it('removes private details from retries and their final dead letters', async () => {
    const id = 'test-lease-private-' + randomUUID()
    const workerId = 'worker-' + randomUUID()
    jobIds.push(id)
    await db.insertInto('background_jobs').values({
      id, job_type: 'notification.create', action: 'notification.create', payload: {user: 'PRIVATE_PAYLOAD'} as never,
      status: 'QUEUED', trace_id: id, priority: -1000, available_at: new Date(0),
      attempt_count: 0, maximum_attempts: 2, created_at: new Date(), updated_at: new Date(),
    }).execute()
    const job = await claimNextJob(db, workerId, 60_000, {idPrefix: id})
    expect(job?.id).toBe(id)
    await scheduleRetry(db, id, workerId, new Date(0), 'ECONNRESET', 'https://test.invalid/PRIVATE_URL')
    const row = () => db.selectFrom('background_jobs').select(['last_error', 'error_code', 'status']).where('id', '=', id).executeTakeFirstOrThrow()
    expect(await row()).toMatchObject({status: 'RETRYING', error_code: 'ECONNRESET', last_error: 'Sensitive failure detail redacted'})
    const claimed = await claimNextJob(db, workerId, 60_000, {idPrefix: id})
    await deadLetterJob(db, claimed!, workerId, 'PRIVATE_ADDRESS@example.test', 'Provider failed at user@example.test', false)
    expect(await row()).toMatchObject({status: 'DEAD_LETTER', error_code: 'UNKNOWN_ERROR', last_error: 'Sensitive failure detail redacted'})
    const failure = await db.selectFrom('job_failures').selectAll().where('job_id', '=', id).executeTakeFirstOrThrow()
    expect(failure.payload).toEqual({})
    expect(JSON.stringify(failure)).not.toMatch(/PRIVATE_|@example/)
  })

  it('never lets two concurrent claimers lease the same job', async () => {
    const jobId = `test-lease-${randomUUID()}`
    jobIds.push(jobId)
    await db
      .insertInto('background_jobs')
      .values({
        id: jobId,
        job_type: 'notification.create',
        payload: {smoke: true} as never,
        status: 'QUEUED',
        action: 'notification.create',
        trace_id: jobId,
        priority: -1_000,
        available_at: new Date(),
        attempt_count: 0,
        maximum_attempts: 5,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()

    const [a, b, c] = await Promise.all([
      claim('worker-a', 60_000),
      claim('worker-b', 60_000),
      claim('worker-c', 60_000),
    ])

    const claimed = [a, b, c].filter(job => job?.id === jobId)
    expect(claimed).toHaveLength(1)
    expect(claimed[0]?.status).toBe('LEASED')
  })

  it('does not reclaim a job whose lease has not expired', async () => {
    const jobId = `test-lease-${randomUUID()}`
    jobIds.push(jobId)
    await db
      .insertInto('background_jobs')
      .values({
        id: jobId,
        job_type: 'notification.create',
        payload: {smoke: true} as never,
        status: 'QUEUED',
        action: 'notification.create',
        trace_id: jobId,
        priority: -1_000,
        available_at: new Date(),
        attempt_count: 0,
        maximum_attempts: 5,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()

    const first = await claim('worker-a', 60_000)
    expect(first?.id).toBe(jobId)

    const second = await claim('worker-b', 60_000)
    expect(second?.id).not.toBe(jobId)
  })

  it('dead-letters exhausted expired leases without retaining their payload', async () => {
    const jobId = `test-lease-${randomUUID()}`
    jobIds.push(jobId)
    await db
      .insertInto('background_jobs')
      .values({
        id: jobId,
        job_type: 'notification.create',
        payload: {apiKey: 'must-not-survive'} as never,
        status: 'LEASED',
        action: 'notification.create',
        trace_id: jobId,
        priority: -1_000,
        available_at: new Date(0),
        lease_owner: 'crashed-worker',
        lease_expires_at: new Date(0),
        attempt_count: 1,
        maximum_attempts: 1,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()

    // The reaper intentionally processes a bounded batch across the shared queue.
    // Other suites may leave additional expired fixtures, so assert that this
    // invocation did work and prove this job's state below instead of assuming
    // exclusive ownership of the database.
    expect(await reapExpiredLeases(db)).toBeGreaterThanOrEqual(1)
    const job = await db.selectFrom('background_jobs').select(['status', 'error_class', 'finished_at']).where('id', '=', jobId).executeTakeFirstOrThrow()
    expect(job).toMatchObject({status: 'DEAD_LETTER', error_class: 'WORKER_LEASE_EXPIRED'})
    expect(job.finished_at).not.toBeNull()
    const failure = await db.selectFrom('job_failures').select(['payload', 'payload_fingerprint', 'error_message']).where('job_id', '=', jobId).executeTakeFirstOrThrow()
    expect(failure.payload).toEqual({})
    expect(failure.payload_fingerprint).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(failure.error_message).not.toContain('must-not-survive')
  })

  it('reclaims a crashed worker lease and fences the stale worker from completion', async () => {
    const jobId = `test-lease-crash-reclaim-${randomUUID()}`
    jobIds.push(jobId)
    await db
      .insertInto('background_jobs')
      .values({
        id: jobId,
        job_type: 'audit.checkpoint',
        payload: {probe: 'crash-reclaim'} as never,
        status: 'QUEUED',
        action: 'audit.checkpoint',
        trace_id: jobId,
        priority: -1_000,
        available_at: new Date(0),
        attempt_count: 0,
        maximum_attempts: 5,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()

    const first = await claim('crashed-worker', 1)
    expect(first?.id).toBe(jobId)
    await markJobRunning(db, jobId, 'crashed-worker')
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(await reapExpiredLeases(db)).toBeGreaterThanOrEqual(1)

    const reclaimed = await claim('recovery-worker', 60_000)
    expect(reclaimed?.id).toBe(jobId)
    await markJobRunning(db, jobId, 'recovery-worker')
    await expect(completeJob(db, jobId, 'crashed-worker')).rejects.toMatchObject({code: 'JOB_LEASE_LOST'})
    await completeJob(db, jobId, 'recovery-worker')

    const final = await db
      .selectFrom('background_jobs')
      .select(['status', 'attempt_count', 'lease_owner', 'lease_expires_at'])
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow()
    expect(final).toMatchObject({status: 'SUCCEEDED', attempt_count: 2, lease_owner: null, lease_expires_at: null})
  })
})
