import {describe, expect, it} from 'vitest'
import {releaseChannelFromMps} from '../src/modules/github-release-sync-service.js'
import {importReleaseChannel, parseReleaseChannel} from '../src/modules/release-channel.js'

const mps = (channel?: unknown) => Buffer.from(JSON.stringify(channel === undefined ? {release: {}} : {release: {channel}}))

describe('channel honesty', () => {
  it('maps development to dev and never to stable', () => {
    expect(parseReleaseChannel('development')).toBe('dev')
    expect(releaseChannelFromMps(mps('development'))).toBe('dev')
  })
  it('passes through only exactly declared registry channels', () => {
    for (const channel of ['stable', 'beta', 'rc', 'dev'] as const) {
      expect(parseReleaseChannel(channel)).toBe(channel)
      expect(releaseChannelFromMps(mps(channel))).toBe(channel)
    }
  })
  it('rejects missing and unknown channels instead of defaulting', () => {
    for (const value of [undefined, null, '', 'Stable', 'production', 'alpha', 1, {}]) {
      expect(() => parseReleaseChannel(value)).toThrow(/Release channel/)
    }
    expect(() => releaseChannelFromMps(mps())).toThrow(/Release channel/)
    expect(() => releaseChannelFromMps(Buffer.from('{}'))).toThrow(/Release channel/)
    expect(() => releaseChannelFromMps(mps('nightly'))).toThrow(/Release channel/)
  })
  it('direct imports: explicit wins, manifest declaration is honoured, unstated is dev', () => {
    expect(importReleaseChannel('stable', {release: {channel: 'development'}})).toBe('stable')
    expect(importReleaseChannel(undefined, {release: {channel: 'development'}})).toBe('dev')
    expect(importReleaseChannel(undefined, {release: {channel: 'beta'}})).toBe('beta')
    expect(importReleaseChannel(undefined, {})).toBe('dev')
    expect(() => importReleaseChannel('nightly', {})).toThrow(/Release channel/)
    expect(() => importReleaseChannel(undefined, {release: {channel: 'nightly'}})).toThrow(/Release channel/)
  })
})
