import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'

const read = (name: string) =>
  readFileSync(new URL(`../../../ops/node/${name}`, import.meta.url), 'utf8')

describe('GreenField Child node package invariants', () => {
  it('is loopback/private by default and publishes no database', () => {
    const compose = read('compose.node.yml')
    expect(compose).toContain("'127.0.0.1:${NODE_API_PORT:-44020}:4020'")
    expect(compose).not.toContain('5432:5432')
    expect(compose).not.toMatch(/0\.0\.0\.0:\d+:4020/)
    expect(compose).toContain('greenfield-api.Dockerfile')
    expect(compose).toContain('greenfield-worker.Dockerfile')
    expect(compose).toContain('/v1/health/ready')
  })

  it('generates secrets locally, closes registration, and refuses overwrite', () => {
    const init = read('init-node.mjs')
    expect(init).toContain('randomBytes')
    expect(init).toContain('0o600')
    expect(init).toContain('MODULA_REGISTRATION_MODE=closed')
    expect(init).toContain('Refusing to overwrite')
    expect(init).not.toContain('console.log(env')
  })

  it('tiers shared hosting honestly and static export copies no keys', () => {
    const readme = read('README.md')
    expect(readme).toContain('Full Child')
    expect(readme).toContain('Not built')
    expect(readme).toContain('Static')
    const staticExport = read('static-identity.mjs')
    expect(staticExport).not.toContain('.pem')
    expect(staticExport).not.toContain('copyFileSync(join(resolve(nodeDir), \'node.env\')')
  })
})
