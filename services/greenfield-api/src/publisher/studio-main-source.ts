import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {consoleError, PublisherConsoleError} from './release-job-core.js'

export type MainTarget = {
  publisherId: string; productId: string; kind: 'panel' | 'module'; repository: string; repositoryId: string
  tokenFile: string; allowBeta: boolean; firstParty: boolean; licenceEvidence: string
}

export const mainPrefix = 'modula-main-'
const missing = (): never => consoleError('SIGNING_NOT_CONFIGURED', 'Configure one read-only main source for this product')
const failed = (): never => consoleError('GITHUB_UNAVAILABLE', 'Cannot read this private repository at main. Check its ID, access, size and branch.')
const oid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s)
const maxFile = 12_000_000
const maxTotal = 42_000_000

export async function mainTarget(productId: unknown): Promise<MainTarget> {
  const path = process.env.MODULA_STUDIO_MAIN_TARGETS_FILE
  if (typeof productId !== 'string' || productId.length > 96 || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/.test(productId)) {
    return consoleError('INVALID_REQUEST', 'Choose a registered product')
  }
  if (!path?.startsWith('/')) return missing()
  const targets = await readFile(path, 'utf8').then(text => JSON.parse(text)).catch(() => null)
  if (!Array.isArray(targets)) return missing()
  const matches = targets.filter(t => t?.productId === productId)
  const t = matches[0]
  if (matches.length !== 1 || !['panel', 'module'].includes(t.kind) ||
      typeof t.repository !== 'string' || !/^[\w-]{1,39}\/[a-z\d][a-z\d._-]{0,99}$/i.test(t.repository) ||
      t.repository.includes('..') || t.repository.endsWith('.git') ||
      typeof t.repositoryId !== 'string' || !/^[1-9]\d+$/.test(t.repositoryId) ||
      typeof t.publisherId !== 'string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(t.publisherId) ||
      typeof t.tokenFile !== 'string' || !t.tokenFile.startsWith('/') ||
      typeof t.allowBeta !== 'boolean' || typeof t.firstParty !== 'boolean' ||
      (t.allowBeta && (typeof t.licenceEvidence !== 'string' || !/^[\w.:-]{3,120}$/.test(t.licenceEvidence)))) return missing()
  return t
}

export interface MainSnapshot {
  commit: string
  read(paths: string[]): Promise<Map<string, Buffer>>
}

// A new instance per operation. The endpoint and every request method are fixed.
// No checkout, archive extraction, repository scripts, dependencies or redirects.
export class MainRepository {
  private remaining = maxTotal
  private readonly deadline = AbortSignal.timeout(60_000)
  constructor(private readonly target: MainTarget, private readonly transport: typeof fetch = fetch) {}

  private async get(path: string, limit = 1_048_576) {
    try {
      const token = (await readFile(this.target.tokenFile, 'utf8')).trim()
      if (!token || /[\s\0]/.test(token)) return failed()
      const response = await this.transport('https://api.github.com/repos/' + this.target.repository + path, {
        method: 'GET', signal: AbortSignal.any([this.deadline, AbortSignal.timeout(15_000)]), redirect: 'error',
        headers: {authorization: 'Bearer ' + token, accept: 'application/vnd.github+json'},
      })
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel()
        return failed()
      }
      const reader = response.body.getReader()
      const frames: Buffer[] = []
      let size = 0
      for (;;) {
        const {done, value} = await reader.read()
        if (done) break
        if ((size += value.length) > limit) {
          await reader.cancel()
          return failed()
        }
        frames.push(Buffer.from(value))
      }
      return JSON.parse(Buffer.concat(frames, size).toString()) as Record<string, unknown>
    } catch (error) {
      if (error instanceof PublisherConsoleError) throw error
      return failed()
    }
  }

  async head() {
    const repo = await this.get('')
    if (repo.private !== true || repo.archived !== false || repo.full_name !== this.target.repository ||
        String(repo.id) !== this.target.repositoryId || repo.default_branch !== 'main') return failed()
    const ref = await this.get('/git/ref/heads/main')
    const object = ref.object as {type: string; sha: string} | undefined
    if (ref.ref !== 'refs/heads/main' || object?.type !== 'commit' || !oid(object.sha)) return failed()
    return object.sha
  }

  async snapshot(): Promise<MainSnapshot> {
    const commit = await this.head()
    const record = await this.get('/git/commits/' + commit)
    const tree = (record.tree as {sha?: string} | undefined)?.sha
    if (record.sha !== commit || !oid(tree)) return failed()
    const result = await this.get('/git/trees/' + tree + '?recursive=1', 4_194_304)
    if (result.truncated !== false || result.sha !== tree || !Array.isArray(result.tree)) return failed()
    const entries = new Map<string, {sha: string; size: number}>()
    for (const item of result.tree) {
      if (item?.type !== 'blob' || item.mode !== '100644') continue
      if (typeof item.path !== 'string' || entries.has(item.path)) return failed()
      entries.set(item.path, item)
    }
    return {commit, read: async paths => {
      const files = new Map<string, Buffer>()
      const queue = paths.map(path => {
        const item = entries.get(path)
        if (!item || !oid(item.sha) || !Number.isSafeInteger(item.size) || item.size < 1 ||
            item.size > (path === 'modula.product.json' ? 524288 : maxFile) || (this.remaining -= item.size) < 0) {
          return consoleError('INVALID_SOURCE_RELEASE', 'Missing, unsafe or oversized file in main package inventory')
        }
        return {path, sha: item.sha, size: item.size}
      })
      // Bound concurrency and bytes independently of repository size.
      while (queue.length) {
        await Promise.all(queue.splice(0, 4).map(async ({path, sha, size}) => {
          const blob = await this.get('/git/blobs/' + sha, Math.ceil(size * 1.5) + 4096)
          if (blob.sha !== sha || blob.size !== size || blob.encoding !== 'base64' || typeof blob.content !== 'string') return failed()
          const bytes = Buffer.from(blob.content, 'base64')
          if (bytes.length !== size || createHash('sha1').update('blob ' + size + '\0').update(bytes).digest('hex') !== sha ||
              bytes.subarray(0, 42).toString().startsWith('version https://git-lfs.github.com/spec/')) return failed()
          files.set(path, bytes)
        }))
      }
      return files
    }}
  }
}
