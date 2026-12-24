import {mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {readRecoveryStatus} from '../src/publisher/recovery-status.js'
import {writeRecoveryStatus} from '../src/publisher/runner-health.js'

describe('one-way signing runner health', () => {
  let directory: string
  let snapshot: string
  let token: string
  const unknown = {vault: 'unknown', credential: 'unknown', observedAt: null}
  const vault = 'https://vault.example.invalid'
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'signing-status-'))
    snapshot = join(directory, 'status.json')
    token = join(directory, 'workload')
  })
  afterEach(async () => { await rm(directory, {force: true, recursive: true}) })

  it.each([[200, 'active'], [503, 'sealed'], [501, 'uninitialized'], [429, 'standby'], [502, 'unknown']] as const)(
    'reads Vault HEAD %i without transmitting credentials', async (status, expected) => {
      await writeFile(token, 'sensitive-fixture')
      const request = vi.fn(async () => new Response(null, {status}))
      await writeRecoveryStatus(vault, token, snapshot, request)
      expect(request).toHaveBeenCalledExactlyOnceWith(new URL(vault + '/v1/sys/health'), {
        method: 'HEAD', credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal),
      })
      const data = await readRecoveryStatus(snapshot)
      expect(data).toEqual({vault: expected, credential: 'present', observedAt: expect.any(Number)})
      expect(JSON.parse(await readFile(snapshot, 'utf8'))).toEqual(data)
    })

  it('discards errors, missing credentials and symlinks', async () => {
    const request = vi.fn(async () => { throw new Error('private diagnostics') })
    await writeRecoveryStatus(vault, token, snapshot, request)
    expect(await readRecoveryStatus(snapshot)).toEqual({vault: 'unknown', credential: 'unavailable', observedAt: expect.any(Number)})
    await symlink(snapshot, token)
    await writeRecoveryStatus('http://insecure.invalid', token, snapshot, request)
    expect(request).toHaveBeenCalledTimes(1)
    expect(await readRecoveryStatus(snapshot)).toMatchObject({vault: 'unknown', credential: 'unavailable'})
    expect(await readRecoveryStatus(token)).toEqual(unknown)
  })

  it('rejects missing, stale, future, oversized, malformed and extra data', async () => {
    const now = Date.now()
    const sample = {observedAt: now, vault: 'active', credential: 'present'}
    expect(await readRecoveryStatus(snapshot)).toEqual(unknown)
    await writeFile(snapshot, JSON.stringify(sample))
    expect(await readRecoveryStatus(snapshot, now + 90_001)).toEqual(unknown)
    expect(await readRecoveryStatus(snapshot, now - 1)).toEqual(unknown)
    for (const bad of ['{', JSON.stringify({...sample, diagnostic: 'sensitive'}), ' '.repeat(513) + JSON.stringify(sample)]) {
      await writeFile(snapshot, bad)
      expect(await readRecoveryStatus(snapshot)).toEqual(unknown)
    }
  })
})
