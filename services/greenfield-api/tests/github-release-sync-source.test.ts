import {describe, expect, it} from 'vitest'
import {GITHUB_SYNC_TIMEOUTS, HttpGithubReleaseSource, type GithubReleaseAsset} from '../src/modules/github-release-sync-service.js'
import {ModuleDomainError} from '../src/modules/module-errors.js'

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return ((url: unknown, init?: RequestInit) => handler(String(url), init)) as unknown as typeof fetch
}

async function expectValidationFailed(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ModuleDomainError)
    expect((error as ModuleDomainError).code).toBe('VALIDATION_FAILED')
    expect((error as ModuleDomainError).message).toMatch(pattern)
    return
  }
  throw new Error('expected the promise to reject with VALIDATION_FAILED')
}

const ASSET: GithubReleaseAsset = {name: 'package.tgz', size: 4, apiUrl: 'https://api.github.com/repos/o/r/releases/assets/1', digest: null}

/** A fetch that never settles until its abort signal fires, like a hung connection. */
function neverResolvingFetch(init?: RequestInit): Promise<Response> {
  const signal = init?.signal
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), {once: true})
  })
}

/**
 * A body stream that yields each chunk on demand (highWaterMark 0), so the
 * number of pulls proves how much of the body the reader actually consumed.
 * After `hangAfter` chunks it stalls forever, like a slow-drip response.
 */
function countingStream(chunks: Uint8Array[], hangAfter?: number): {stream: ReadableStream<Uint8Array>; pulled: () => number} {
  let pulled = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (hangAfter !== undefined && pulled >= hangAfter) return new Promise<void>(() => {})
      const next = chunks[pulled]
      if (next === undefined) {
        controller.close()
        return
      }
      controller.enqueue(next)
      pulled += 1
    },
  }, {highWaterMark: 0})
  return {stream, pulled: () => pulled}
}

function streamResponse(chunks: Uint8Array[], hangAfter?: number): {response: Response; pulled: () => number} {
  const {stream, pulled} = countingStream(chunks, hangAfter)
  return {response: new Response(stream, {status: 200}), pulled}
}

describe('HttpGithubReleaseSource timeouts', () => {
  it('uses a 30 second API timeout and a 120 second download timeout by default', () => {
    expect(GITHUB_SYNC_TIMEOUTS.apiMs).toBe(30_000)
    expect(GITHUB_SYNC_TIMEOUTS.downloadMs).toBe(120_000)
  })

  it('times out a hung GitHub API call as VALIDATION_FAILED', async () => {
    const source = new HttpGithubReleaseSource({fetchImpl: stubFetch((_url, init) => neverResolvingFetch(init)), apiTimeoutMs: 25})
    const started = Date.now()
    await expectValidationFailed(source.getRelease('owner/repo', 'v1.0.0'), /timed out after 0\.025 seconds/)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('times out a stalled asset download mid-body as VALIDATION_FAILED', async () => {
    const {response} = streamResponse([new TextEncoder().encode('first')], 1)
    const source = new HttpGithubReleaseSource({fetchImpl: stubFetch(async () => response), downloadTimeoutMs: 25})
    const started = Date.now()
    await expectValidationFailed(source.downloadAsset(ASSET, 1024), /download timed out after 0\.025 seconds/)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('aborts an over-limit asset while streaming instead of buffering it', async () => {
    const chunk = new TextEncoder().encode('12345678')
    const {response, pulled} = streamResponse([chunk, chunk, chunk])
    const source = new HttpGithubReleaseSource({fetchImpl: stubFetch(async () => response)})
    // No content-length header: the declared size cannot be trusted, so the
    // running byte count is the only guard. The third chunk must never be pulled.
    await expectValidationFailed(source.downloadAsset(ASSET, 10), /exceeds 10 bytes/)
    expect(pulled()).toBe(2)
  })

  it('still rejects an asset whose declared content-length exceeds the limit before reading', async () => {
    const {response, pulled} = streamResponse([new TextEncoder().encode('x')], 1)
    const oversized = new Response(response.body, {status: 200, headers: {'content-length': '9999'}})
    const source = new HttpGithubReleaseSource({fetchImpl: stubFetch(async () => oversized)})
    await expectValidationFailed(source.downloadAsset(ASSET, 10), /exceeds 10 bytes/)
    expect(pulled()).toBe(0)
  })

  it('streams a small asset in order without changing the bytes', async () => {
    const encoder = new TextEncoder()
    const {response} = streamResponse([encoder.encode('hel'), encoder.encode('lo '), encoder.encode('world')])
    const source = new HttpGithubReleaseSource({fetchImpl: stubFetch(async () => response)})
    const bytes = await source.downloadAsset(ASSET, 1024)
    expect(bytes.toString('utf8')).toBe('hello world')
  })

  it('reads release metadata unchanged on the happy path', async () => {
    const body = {tag_name: 'v1.0.0', draft: false, prerelease: false, assets: [{name: 'package.tgz', size: 4, url: 'https://api.github.com/repos/o/r/releases/assets/1', digest: null}]}
    const source = new HttpGithubReleaseSource({fetchImpl: stubFetch(async () => new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}}))})
    const release = await source.getRelease('owner/repo', 'v1.0.0')
    expect(release.tagName).toBe('v1.0.0')
    expect(release.assets).toHaveLength(1)
    expect(release.assets[0]?.name).toBe('package.tgz')
  })

  it('lets a non-timeout transport error propagate unchanged', async () => {
    const failure = new TypeError('fetch failed')
    const source = new HttpGithubReleaseSource({fetchImpl: stubFetch(async () => { throw failure })})
    await expect(source.getRelease('owner/repo', 'v1.0.0')).rejects.toBe(failure)
  })
})
