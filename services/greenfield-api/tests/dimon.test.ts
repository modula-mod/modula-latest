import Fastify from 'fastify'
import {describe, expect, it} from 'vitest'
import {loadConfig} from '../src/config/env.js'
import {registerDimonRoutes} from '../src/domains/dimon/routes.js'
import {DimonService, TDIM_VALUELESS_LABEL, type DimonFetchLike} from '../src/domains/dimon/service.js'
import type {ModulaDb} from '../src/database/client.js'

// DIMON devnet surface tests: no database, no chain. The gate reads go
// through a minimal fake of the two kysely queries the service makes;
// the chain RPC is a stubbed fetch in the CometBFT /status shape.

const ADULT_DOB = new Date('1990-06-15T00:00:00Z')
const MINOR_DOB = new Date('2015-06-15T00:00:00Z')

function fakeDb(account: Record<string, unknown> | undefined, programme?: Record<string, unknown>): ModulaDb {
  const builderFor = (row: unknown) => {
    const builder: Record<string, unknown> = {
      select: () => builder,
      where: () => builder,
      executeTakeFirst: async () => row,
    }
    return builder
  }
  return {
    selectFrom: (table: string) => builderFor(table === 'greenfield_accounts' ? account : programme),
  } as unknown as ModulaDb
}

const operatorAccount = {primary_handle: 'andrei', status: 'active', date_of_birth: ADULT_DOB}
const memberAccount = {primary_handle: 'devperson', status: 'active', date_of_birth: ADULT_DOB}
const plainAccount = {primary_handle: 'someone', status: 'active', date_of_birth: ADULT_DOB}
const minorOperatorAccount = {primary_handle: 'andrei', status: 'active', date_of_birth: MINOR_DOB}

const rpcUp: DimonFetchLike = async () => ({
  ok: true,
  status: 200,
  json: async () => ({
    jsonrpc: '2.0',
    id: -1,
    result: {
      node_info: {network: 'dimon-devnet-anchor-1'},
      sync_info: {
        latest_block_height: '4242',
        latest_app_hash: 'ab'.repeat(32),
      },
    },
  }),
})

const rpcDown: DimonFetchLike = async () => {
  throw new Error('connect ECONNREFUSED 127.0.0.1:26661')
}

const rpcGarbage: DimonFetchLike = async () => ({
  ok: true,
  status: 200,
  json: async () => ({result: {node_info: {}, sync_info: {latest_block_height: 'soon'}}}),
})

const enabledConfig = {enabled: true, rpcUrl: 'http://127.0.0.1:26661'}
const disabledConfig = {enabled: false, rpcUrl: 'http://127.0.0.1:26661'}

describe('DimonService developer gate (PR #629 pattern)', () => {
  it('refuses when the surface flag is off, before any gate or RPC work', async () => {
    const service = new DimonService(fakeDb(operatorAccount), disabledConfig, ['andrei'], rpcUp)
    await expect(service.status('acct-1')).rejects.toMatchObject({code: 'CAPABILITY_DISABLED'})
  })

  it('refuses a non-developer account', async () => {
    const service = new DimonService(fakeDb(plainAccount), enabledConfig, ['andrei'], rpcUp)
    await expect(service.status('acct-2')).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('refuses an unknown account', async () => {
    const service = new DimonService(fakeDb(undefined), enabledConfig, ['andrei'], rpcUp)
    await expect(service.status('acct-missing')).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('refuses a minor even when the handle is an allowlisted operator (age fails closed)', async () => {
    const service = new DimonService(fakeDb(minorOperatorAccount), enabledConfig, ['andrei'], rpcUp)
    await expect(service.status('acct-3')).rejects.toMatchObject({code: 'FORBIDDEN'})
  })

  it('admits an ACTIVE Developer Programme member who is not an operator', async () => {
    const service = new DimonService(fakeDb(memberAccount, {state: 'ACTIVE'}), enabledConfig, ['andrei'], rpcUp)
    await expect(service.status('acct-4')).resolves.toMatchObject({chainId: 'dimon-devnet-anchor-1'})
  })
})

describe('DimonService chain read', () => {
  it('answers CAPABILITY_DISABLED when the RPC is unreachable — never fabricated chain data', async () => {
    const service = new DimonService(fakeDb(operatorAccount), enabledConfig, ['andrei'], rpcDown)
    await expect(service.status('acct-1')).rejects.toMatchObject({code: 'CAPABILITY_DISABLED'})
  })

  it('answers CAPABILITY_DISABLED when the RPC payload shape drifts', async () => {
    const service = new DimonService(fakeDb(operatorAccount), enabledConfig, ['andrei'], rpcGarbage)
    await expect(service.status('acct-1')).rejects.toMatchObject({code: 'CAPABILITY_DISABLED'})
  })

  it('shapes the /status payload with the valueless tDIM labelling', async () => {
    const service = new DimonService(fakeDb(operatorAccount), enabledConfig, ['andrei'], rpcUp)
    const status = await service.status('acct-1')
    expect(status).toEqual({
      network: 'devnet',
      chainId: 'dimon-devnet-anchor-1',
      latestHeight: 4242,
      appHash: 'AB'.repeat(32),
      anchorChain: true,
      asset: {symbol: 'tDIM', label: TDIM_VALUELESS_LABEL},
    })
    expect(status.asset.label).toContain('valueless test asset')
    expect(status.asset.label).toContain('no real value')
    expect(status.asset.label).toContain('not purchasable')
  })
})

describe('DIMON surface config', () => {
  function configEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      NODE_ENV: 'test',
      MODULA_ENVIRONMENT: 'development',
      MODULA_API_HOST: '127.0.0.1',
      MODULA_API_PORT: '4099',
      MODULA_PUBLIC_API_URL: 'https://api.test.modula.digital',
      MODULA_DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/modula_test',
      MODULA_DATABASE_MIGRATOR_URL: 'postgres://test:test@127.0.0.1:5432/modula_test',
      MODULA_ALLOWED_ORIGINS: 'https://modula.digital',
      ...overrides,
    }
  }

  it('defaults the surface off with the loopback anchor-chain RPC as the default URL', () => {
    const config = loadConfig(configEnv())
    expect(config.dimon.enabled).toBe(false)
    expect(config.dimon.rpcUrl).toBe('http://127.0.0.1:26661')
  })

  it('parses the enable flag and a loopback RPC override', () => {
    const config = loadConfig(configEnv({MODULA_DIMON_SURFACE_ENABLED: 'true', MODULA_DIMON_RPC_URL: 'http://127.0.0.1:26961'}))
    expect(config.dimon.enabled).toBe(true)
    expect(config.dimon.rpcUrl).toBe('http://127.0.0.1:26961')
  })

  it('refuses to boot with a non-loopback or credentialed RPC URL (fail-closed)', () => {
    expect(() => loadConfig(configEnv({MODULA_DIMON_RPC_URL: 'https://example.com:26661'}))).toThrow(/MODULA_DIMON_RPC_URL/)
    expect(() => loadConfig(configEnv({MODULA_DIMON_RPC_URL: 'http://user:pass@127.0.0.1:26661'}))).toThrow(/MODULA_DIMON_RPC_URL/)
    expect(() => loadConfig(configEnv({MODULA_DIMON_RPC_URL: 'not a url'}))).toThrow(/MODULA_DIMON_RPC_URL/)
  })
})

describe('GET /v1/dev/dimon/status route', () => {
  async function buildApp(dimonConfig: typeof enabledConfig, db: ModulaDb, fetchFn: DimonFetchLike) {
    const app = Fastify()
    const sessions = {
      resolveAccess: async (token: string) => (token === 'good-token' ? {accountId: 'acct-1'} : null),
    }
    const config = {dimon: dimonConfig, adminHandles: ['andrei']}
    await registerDimonRoutes(app as never, db, config as never, sessions as never, {profileConfig: {}}, {fetchFn})
    await app.ready()
    return app
  }

  it('rejects unauthenticated requests', async () => {
    const app = await buildApp(enabledConfig, fakeDb(operatorAccount), rpcUp)
    const response = await app.inject({method: 'GET', url: '/v1/dev/dimon/status'})
    expect(response.statusCode).toBe(401)
    await app.close()
  })

  it('answers the disabled refusal when the flag is off', async () => {
    const app = await buildApp(disabledConfig, fakeDb(operatorAccount), rpcUp)
    const response = await app.inject({method: 'GET', url: '/v1/dev/dimon/status', headers: {authorization: 'Bearer good-token'}})
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('CAPABILITY_DISABLED')
    await app.close()
  })

  it('refuses non-developers through the route', async () => {
    const app = await buildApp(enabledConfig, fakeDb(plainAccount), rpcUp)
    const response = await app.inject({method: 'GET', url: '/v1/dev/dimon/status', headers: {authorization: 'Bearer good-token'}})
    expect(response.statusCode).toBe(403)
    expect(response.json().error.code).toBe('FORBIDDEN')
    await app.close()
  })

  it('serves the shaped payload to a developer when the RPC is up', async () => {
    const app = await buildApp(enabledConfig, fakeDb(operatorAccount), rpcUp)
    const response = await app.inject({method: 'GET', url: '/v1/dev/dimon/status', headers: {authorization: 'Bearer good-token'}})
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.data.network).toBe('devnet')
    expect(body.data.chainId).toBe('dimon-devnet-anchor-1')
    expect(body.data.latestHeight).toBe(4242)
    expect(body.data.asset).toEqual({symbol: 'tDIM', label: TDIM_VALUELESS_LABEL})
    await app.close()
  })
})
