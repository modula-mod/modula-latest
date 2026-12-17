import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {describe, expect, it} from 'vitest'

const script = fileURLToPath(new URL('../../../ops/node/static-identity.mjs', import.meta.url))
const run = (nodeDir: string, outDir: string) =>
  spawnSync(process.execPath, [script, nodeDir, outDir], {encoding: 'utf8'})

const manifest = {
  short_name: 'child-01',
  node_id: 'gf-node:00000000-0000-7000-8000-000000000001',
  digest: 'a'.repeat(64),
  signature: 'c2lnbmF0dXJl',
  expires_at: '2027-01-01T00:00:00.000Z',
  local_proof: true,
}

function nodeWith(value: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'gf-static-identity-'))
  const node = join(dir, 'node')
  mkdirSync(join(node, 'keys'), {recursive: true})
  writeFileSync(join(node, 'keys', 'placeholder.txt'), 'not a key\n')
  writeFileSync(join(node, 'node-manifest.json'), JSON.stringify(value) + '\n')
  return node
}

describe('static identity export guard', () => {
  it('exports a complete manifest to a separate directory', () => {
    const node = nodeWith(manifest)
    const out = join(node, '..', 'out')
    const result = run(node, out)
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(join(out, 'node-manifest.json'), 'utf8'))).toEqual(manifest)
    expect(readFileSync(join(out, 'index.html'), 'utf8')).toContain('child-01')
    expect(existsSync(join(out, 'keys'))).toBe(false)
  })

  it('still allows the default static subdirectory inside the node', () => {
    const node = nodeWith(manifest)
    const result = run(node, join(node, 'static'))
    expect(result.status, result.stderr).toBe(0)
    expect(existsSync(join(node, 'static', 'index.html'))).toBe(true)
  })

  it('refuses an empty or incomplete manifest before writing anything', () => {
    for (const bad of [
      {},
      {...manifest, signature: undefined},
      {...manifest, node_id: ''},
      {...manifest, digest: 42},
      {...manifest, local_proof: 'yes'},
      [],
      null,
    ]) {
      const node = nodeWith(bad)
      const out = join(node, '..', 'out')
      const result = run(node, out)
      expect(result.status, JSON.stringify(bad)).not.toBe(0)
      expect(existsSync(out)).toBe(false)
    }
  })

  it('refuses to export into the node directory or an ancestor of it', () => {
    const node = nodeWith(manifest)
    for (const out of [node, join(node, '..')]) {
      const result = run(node, out)
      expect(result.status, out).not.toBe(0)
      expect(existsSync(join(out, 'index.html'))).toBe(false)
    }
  })

  it('refuses a symlink that resolves to the node directory', () => {
    const node = nodeWith(manifest)
    const link = join(node, '..', 'link')
    symlinkSync(node, link)
    const result = run(node, link)
    expect(result.status).not.toBe(0)
    expect(existsSync(join(node, 'index.html'))).toBe(false)
  })

  it('refuses keys and every other subdirectory inside the node', () => {
    const node = nodeWith(manifest)
    mkdirSync(join(node, 'data'))
    writeFileSync(join(node, 'data', 'placeholder.txt'), 'not public\n')
    for (const out of [
      join(node, 'keys'),
      join(node, 'data'),
      join(node, 'keys', 'new'),
      join(node, 'static', 'nested'),
      join(node, 'new-dir'),
    ]) {
      const result = run(node, out)
      expect(result.status, out).not.toBe(0)
      expect(existsSync(join(out, 'index.html')), out).toBe(false)
      expect(existsSync(join(out, 'node-manifest.json')), out).toBe(false)
    }
    expect(readFileSync(join(node, 'keys', 'placeholder.txt'), 'utf8')).toBe('not a key\n')
  })

  it('refuses symlinks into keys, including a static link and a new child', () => {
    const node = nodeWith(manifest)
    const link = join(node, '..', 'keys-link')
    symlinkSync(join(node, 'keys'), link)
    for (const out of [link, join(link, 'new')]) {
      expect(run(node, out).status, out).not.toBe(0)
    }
    expect(existsSync(join(node, 'keys', 'index.html'))).toBe(false)
    expect(existsSync(join(node, 'keys', 'new'))).toBe(false)

    const other = nodeWith(manifest)
    symlinkSync(join(other, 'keys'), join(other, 'static'))
    expect(run(other, join(other, 'static')).status).not.toBe(0)
    expect(existsSync(join(other, 'keys', 'index.html'))).toBe(false)
  })

  it('treats the filesystem root as an ancestor, by logic only', async () => {
    // Never run an export at root: drive the exported predicate directly.
    const {isExportDestinationRefused} = await import(
      new URL('../../../ops/node/static-identity.mjs', import.meta.url).href
    )
    expect(isExportDestinationRefused('/tmp/x/node', '/')).toBe(true)
    expect(isExportDestinationRefused('/node', '/')).toBe(true)
    expect(isExportDestinationRefused('/tmp/x/node', '/tmp/x')).toBe(true)
    expect(isExportDestinationRefused('/tmp/x/node', '/tmp/x/node')).toBe(true)
    expect(isExportDestinationRefused('/tmp/x/node', '/tmp/x/node/keys')).toBe(true)
    expect(isExportDestinationRefused('/tmp/x/node', '/tmp/x/node/static/nested')).toBe(true)
    expect(isExportDestinationRefused('/tmp/x/node', '/tmp/x/node/static')).toBe(false)
    expect(isExportDestinationRefused('/tmp/x/node', '/tmp/x/out')).toBe(false)
    // A sibling sharing a name prefix is outside the node, not inside it.
    expect(isExportDestinationRefused('/tmp/x/node', '/tmp/x/node-other')).toBe(false)
  })
})
