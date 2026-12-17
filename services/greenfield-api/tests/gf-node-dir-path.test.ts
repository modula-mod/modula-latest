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

function runHelp(nodeDir: string, cwd: string, nodeApiPort = '') {
  // bash -x so the port the script actually assigned is observed, not
  // merely that the script exited without printing an error.
  return spawnSync('bash', ['-x', NODE_SH, 'help'], {
    cwd,
    encoding: 'utf8',
    env: {...process.env, NODE_DIR: nodeDir, NODE_PROJECT: 'modula-node-path-test', NODE_API_PORT: nodeApiPort},
  })
}

function observedPort(stderr: string) {
  const assignments = [...stderr.matchAll(/^\+ NODE_API_PORT=(\S+)$/gm)]
  return assignments.at(-1)?.[1]
}

function expectPortRead(result: ReturnType<typeof runHelp>, port: string) {
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('usage: ./node.sh')
  expect(observedPort(result.stderr)).toBe(port)
}

function writeNodeJson(nodeDir: string, contents: string) {
  mkdirSync(nodeDir, {recursive: true})
  writeFileSync(join(nodeDir, 'node.json'), contents)
}

describe('ops/node NODE_DIR handling', () => {
  it('reads node.json from a path containing spaces and an apostrophe', () => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    const nodeDir = join(root, "operator's node")
    writeNodeJson(nodeDir, JSON.stringify({api_port: 44029}))
    expectPortRead(runHelp(nodeDir, root), '44029')
  })

  it('reads node.json from a plain relative NODE_DIR', () => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    writeNodeJson(join(root, 'child'), JSON.stringify({api_port: 44029}))
    expectPortRead(runHelp('child', root), '44029')
  })

  it('reads node.json from a ../ relative NODE_DIR', () => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    writeNodeJson(join(root, 'child'), JSON.stringify({api_port: 44029}))
    mkdirSync(join(root, 'elsewhere'))
    expectPortRead(runHelp('../child', join(root, 'elsewhere')), '44029')
  })

  it('reads node.json from a leading-dash relative NODE_DIR', () => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    writeNodeJson(join(root, '-child'), JSON.stringify({api_port: 44029}))
    expectPortRead(runHelp('-child', root), '44029')
  })

  it('does not read node.json when NODE_API_PORT is already set', () => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    writeNodeJson(join(root, 'child'), '{not json')
    const result = runHelp('child', root, '44031')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('usage: ./node.sh')
  })

  it.each([
    ['malformed JSON', '{not json'],
    ['JSON null', 'null'],
    ['a missing api_port', '{}'],
    ['a string api_port', JSON.stringify({api_port: '44029'})],
    ['a fractional api_port', JSON.stringify({api_port: 44029.5})],
    ['an api_port below the init range', JSON.stringify({api_port: 1023})],
    ['an api_port above 65535', JSON.stringify({api_port: 65536})],
  ])('fails loudly on %s instead of running with a wrong port', (_label, contents) => {
    root = mkdtempSync(join(tmpdir(), 'gf-node-path-'))
    writeNodeJson(join(root, 'child'), contents)
    const result = runHelp('child', root)
    expect(result.status).not.toBe(0)
    expect(result.stdout).not.toContain('usage: ./node.sh')
    expect(result.stderr).toMatch(/^node\.sh: .*node\.json/m)
  })
})
