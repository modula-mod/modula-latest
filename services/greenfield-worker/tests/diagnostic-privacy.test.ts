import {describe, expect, it} from 'vitest'
import {boundedErrorCode, failureSummary} from '../src/jobs/errors.js'
import {loadConfig} from '../src/config.js'
import {createLogger} from '../src/observability/logger.js'

describe('GreenField worker diagnostics', () => {
  function capture() {
    const lines: string[] = []
    const log = createLogger({logLevel: 'info', workerId: 'test-worker:1'}, {
      write(line: string) { lines.push(line) },
    })
    return {log, lines}
  }

  it('keeps actionable diagnostics while dropping provider payloads before database persistence', () => {
    for (const text of ['https://private.test/resource', 'postgres://name:pw@db', 'user@example.test', 'SQL failed\nDETAIL: confidential', '{"body":"hidden"}', 'Authorization: Basic xyz', 'sk-test', 'a'.repeat(321)]) {
      expect(failureSummary(text)).toBe('Operation failed')
    }
    expect(boundedErrorCode('Unexpected data: user@domain')).toBe('UNKNOWN_ERROR')
    expect(boundedErrorCode('JOB_LEASE_LOST')).toBe('JOB_LEASE_LOST')
    expect(failureSummary('ETIMEDOUT')).toBe('Operation timed out')
    expect(failureSummary('a personal message with no markers')).toBe('Operation failed')
    expect(boundedErrorCode('user-controlled-value')).toBe('UNKNOWN_ERROR')
    expect(boundedErrorCode('23505')).toBe('23505')
  })

  it('projects pool, provider and nested job errors before serializing them', () => {
    const {log, lines} = capture()
    const failure = Object.assign(new Error('PRIVATE_PASSWORD'), {
      code: 'ECONNRESET', detail: 'PRIVATE_SQL', response: {body: 'PRIVATE_BODY'},
    })
    log.error({operation: 'job.retry', error: failure, payload: {token: 'PRIVATE_TOKEN'}}, 'retry scheduled')
    log.error({err: failure, backoffMs: 2000, config: {smtpPassword: 'PRIVATE_MAIL'}}, 'transport failed')
    log.error(failure)
    log.error({error: {get code() { throw new Error('PRIVATE_GETTER') }}}, 'unexpected event')
    expect(lines).toHaveLength(4)
    expect(lines.join('')).not.toContain('PRIVATE_')
    expect(JSON.parse(lines[0]!)).toMatchObject({
      service: 'modula-worker', workerId: 'test-worker:1', operation: 'job.retry', error: {code: 'ECONNRESET'},
    })
    expect(JSON.parse(lines[1]!)).toMatchObject({backoffMs: 2000, err: {code: 'ECONNRESET'}})
    expect(JSON.parse(lines[3]!)).toMatchObject({error: {code: 'UNEXPECTED_ERROR'}})
  })

  it('keeps structured worker counters while discarding unrelated content and child secrets', () => {
    const {log, lines} = capture()
    const child = log.child({jobType: 'mail.send', authorization: 'PRIVATE_HEADER', session: {accessJwt: 'PRIVATE_JWT'}})
    child.info({
      operation: 'worker.metrics', recipient_address: 'PRIVATE_ADDRESS', otp: 731749,
      metrics: {jobsCompleted: 3, jobsDeadLettered: 1, body: 'PRIVATE_MAIL', token: 731749},
    }, 'worker metrics')
    expect(lines.join('')).not.toMatch(/PRIVATE_|731749/)
    expect(JSON.parse(lines[0]!)).toMatchObject({
      jobType: 'mail.send', operation: 'worker.metrics', metrics: {jobsCompleted: 3, jobsDeadLettered: 1},
    })
  })
})

describe('GreenField worker configuration', () => {
  it('allows private ATProto test peers and untrusted local packs only in development', () => {
    const env = {NODE_ENV: 'test', MODULA_ENVIRONMENT: 'development', MODULA_DATABASE_URL: 'postgresql://db.local/example'}
    const flags = {MODULA_ATPROTO_SSRF_ALLOW_PRIVATE_NETWORKS: 'true', GREENFIELD_MODULE_ALLOW_UNTRUSTED_DEVELOPMENT_RELEASES: 'true'}
    expect(loadConfig({...env, ...flags})).toMatchObject({ssrfAllowPrivateNetworks: true, moduleAllowUntrustedDevelopmentReleases: true})
    for (const flag of Object.keys(flags)) {
      for (const config of [{MODULA_ENVIRONMENT: 'production'}, {MODULA_ENVIRONMENT: 'preview'}, {NODE_ENV: 'production'}]) {
        expect(() => loadConfig({...env, ...config, [flag]: 'true'})).toThrow(/only valid in development/)
      }
    }
  })
})
