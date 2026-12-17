import {spawnSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {afterEach, describe, expect, it} from 'vitest'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const NODE_SH = join(REPO, 'ops/node/node.sh')
let root: string | undefined

afterEach(() => {
  if (root) rmSync(root, {recursive: true, force: true})
  root = undefined
})

function runHelp(nodeDir: string, cwd: string) {
  return spawnSync('bash', [NODE_SH, 'help'], {
    cwd,
    encoding: 'utf8',
    env: {...process.env, NODE_DIR: nodeDir, NODE_PROJECT: 'modula-node-path-test', NODE_API_PORT: ''},
  })
}

describe('ops/node NODE_DIR handling', () => {
  it('reads node.json from a path containing spaces and an apostrophe', () => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    const nodeDir = join(root, "operator's node")
    mkdirSync(nodeDir)
    writeFileSync(join(nodeDir, 'node.json'), JSON.stringify({api_port: 44029}))
    const result = runHelp(nodeDir, root)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('usage: ./node.sh')
  })

  it('reads node.json from a plain relative NODE_DIR', () => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    mkdirSync(join(root, 'child'))
    writeFileSync(join(root, 'child/node.json'), JSON.stringify({api_port: 44029}))
    const result = runHelp('child', root)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('usage: ./node.sh')
  })
})
