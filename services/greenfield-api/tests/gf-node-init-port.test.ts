import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {afterEach, describe, expect, it} from 'vitest'

const initNode = fileURLToPath(new URL('../../../ops/node/init-node.mjs', import.meta.url))

const temps: string[] = []
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'gf-node-init-port-'))
  temps.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, {recursive: true, force: true})
})

const run = (port: string, out: string) =>
  spawnSync(process.execPath, [initNode, '--port', port, '--out', out], {encoding: 'utf8'})

describe('Child node init port range', () => {
  // Bootstrap is handed --port + 1 as its Postgres port. Accepting 65535
  // here derived 65536, so the bootstrap child refused it only after the
  // output directory had been created, surfacing a stack trace instead of
  // the init usage error. Invalid ports must refuse before anything exists.
  it.each(['1023', '65535', '65536', '44020.5', 'not-a-port'])(
    'refuses --port %s before creating the node directory',
    (port) => {
      const out = join(temp(), 'node')
      const result = run(port, out)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('init-node: --port must be 1024..65534')
      expect(result.stderr).not.toContain('bootstrap-node')
      expect(result.stderr).not.toContain('Command failed')
      expect(existsSync(out)).toBe(false)
    },
  )

  // The boundary ports themselves stay usable. A pre-existing api.env makes
  // init stop at its overwrite refusal, which is checked after the port, so
  // reaching that refusal proves the port passed without generating a node.
  it.each(['1024', '65534'])('accepts boundary --port %s', (port) => {
    const out = join(temp(), 'node')
    mkdirSync(out, {recursive: true})
    writeFileSync(join(out, 'api.env'), '')
    const result = run(port, out)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Refusing to overwrite')
    expect(result.stderr).not.toContain('--port must be')
  })
})
