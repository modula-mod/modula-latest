// Run: node --test tools/api-atlas/lib.test.mjs
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {extractSourceRoutes} from './lib.mjs'

// The Atlas used to read only the handler argument's own text, so auth
// enforced inside a locally-defined wrapper (Moliboo handle(), Gubic
// authed(), AI adminAction()) or a route config (websocket preValidation)
// was labelled anonymous. These fixtures pin the fix, and the
// build-service trap: a method call builds.authenticate() must not resolve
// the local authenticate() helper, or the route would be mislabelled as a
// greenfield session route (it rejects bearer tokens outright).
// The rejection itself may also be spelled without a literal 401: the
// publisher console wrapper answers through send(..., 'UNAUTHENTICATED', ...)
// and the calls signalling socket through statusForError('UNAUTHENTICATED')
// on a consumed ticket. Those two fixtures pin that broadening.
const FIXTURE = `
export async function registerFixtureRoutes(app: any, sessions: any): Promise<void> {
  const handle = (cap: string, fallback: string, fn: (accountId: string, request: any) => Promise<unknown>) =>
    async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, cap)
      if (!auth) return
      return reply.send(await fn(auth.accountId, request))
    }
  const resolve = async (request: any) => {
    const header = request.headers.authorization
    return header?.startsWith('Bearer ') ? sessions.resolveAccess(header.slice(7).trim()) : null
  }
  const authed = (fallback: string, handler: (accountId: string, request: any) => Promise<unknown>) => async (request: any, reply: any) => {
    const auth = await resolve(request)
    if (!auth) return reply.code(401).send({error: 'UNAUTHENTICATED'})
    return reply.send(await handler(auth.accountId, request))
  }
  const authenticate = async (request: any, reply: any) => {
    const header = request.headers.authorization
    const auth = header?.startsWith('Bearer ') ? await sessions.resolveAccess(header.slice(7).trim()) : null
    if (!auth) reply.code(401).send({error: 'UNAUTHENTICATED'})
    return auth
  }
  const send = (reply: any, request: any, code: string, message: string) => reply.send({error: code, message})
  const publishHandle = (fn: (accountId: string, request: any) => Promise<unknown>) => async (request: any, reply: any) => {
    const header = request.headers.authorization
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const auth = token ? await sessions.resolveAccess(token) : null
    if (!auth) return send(reply, request, 'UNAUTHENTICATED', 'Authentication required')
    return reply.send(await fn(auth.accountId, request))
  }
  const authenticateService = async (request: any) => {
    if (request.headers.authorization !== undefined) throw moduleError('UNAUTHENTICATED', 'Raw user bearer token is forbidden')
    const header = request.headers['x-modula-service-assertion']
    if (typeof header !== 'string' || !header.trim()) throw moduleError('UNAUTHENTICATED', 'Service assertion is required')
    const assertion = await assertions.resolve(header.trim())
    if (!assertion) throw moduleError('UNAUTHENTICATED', 'Service assertion is invalid')
    return assertion
  }
  const internal = (handler: (serviceId: string, payload: any) => Promise<unknown>) => async (request: any, reply: any) => {
    if (request.headers.authorization) return reply.code(401).send({error: 'RAW_USER_BEARER_REJECTED'})
    const serviceId = String(request.headers['x-modula-service-id'] ?? '')
    const signature = String(request.headers['x-modula-service-signature'] ?? '')
    await builds.authenticate(serviceId, signature, request.body ?? {})
    return reply.send(await handler(serviceId, request.body ?? {}))
  }

  app.get('/v1/moliboo/inventory', handle('social:read', 'Unable to load inventory', (a: string) => items(a)))
  app.post('/v1/moliboo/outfits', handle('profile:update', 'Unable to save outfit', (a: string, r: any) => save(a, r.body ?? {})))
  app.get('/v1/gubic/library', authed('GUBIC library failed', (a: string) => library(a)))
  app.get('/v1/messaging/socket', {
    websocket: true,
    preHandler: async (request: any, reply: any) => {
      const auth = requireCapability(request, reply, 'social:read')
      if (!auth) return reply
    },
  } as any, async (socket: any, request: any) => {})
  app.get('/v1/publisher/modules', publishHandle((a: string) => modules(a)))
  app.get('/v1/calls/:callId/signalling', {
    websocket: true,
    preHandler: async (request: any, reply: any) => {
      const ticket = bearer(request.headers.authorization)
      const binding = ticket ? await calls.consumeTicket(ticket, 'call') : null
      if (!binding) return reply.code(statusForError('UNAUTHENTICATED')).send({error: 'UNAUTHENTICATED'})
    },
  } as any, async (socket: any, request: any) => {})
  app.get('/v1/backend/products/:productId/identity/context', async (request: any, reply: any) => {
    const assertion = await authenticateService(request)
    return reply.send(await context(assertion))
  })
  app.post('/v1/module-runtime/actions/:targetModuleId/:actionId/:version', async (request: any, reply: any) => {
    const credential = signatureHeader(request, 'x-modula-runtime-credential')
    if (!credential) throw moduleError('UNAUTHENTICATED', 'Module runtime credential is required')
    return reply.send(await runAction(credential))
  })
  app.post('/v1/internal/build-service/claims', internal((serviceId: string, payload: any) => claim(serviceId, payload)))
  app.post('/v1/modules/:moduleId/functions/:functionId/:version/invoke', async (request: any, reply: any) => {
    const auth = await requireGreenfieldAuth(request, reply, sessions)
    if (!auth) return
    const acting = signatureHeader(request, 'x-acting-actor')
    return reply.send(await invokeFunction(auth.accountId, acting))
  })
  app.get('/v1/discover', async (request: any, reply: any) => reply.send(await discover()))
  app.get('/v1/search', async (request: any, reply: any) => reply.send(await search(request.auth?.actorId ?? null)))
}

function requireCapability(request: any, reply: any, cap: string) { return {accountId: 'a'} }
const builds = {authenticate: async (...args: any[]) => {}}
const items = async (a: string) => []
const save = async (a: string, b: any) => ({})
const library = async (a: string) => []
const assertions = {resolve: async (...args: any[]) => ({productId: 'p'})}
const moduleError = (code: string, message: string) => new Error(message)
const context = async (a: any) => ({})
const signatureHeader = (request: any, name: string) => request.headers[name]
const runAction = async (c: any) => ({})
const invokeFunction = async (a: string, b: any) => ({})
const modules = async (a: string) => []
const calls = {consumeTicket: async (...args: any[]) => null}
const bearer = (header: any) => (typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '')
const statusForError = (code: string) => 401
const claim = async (s: string, p: any) => ({})
const discover = async () => []
const search = async (actorId: string | null) => []
`

function fixtureRoutes(source) {
  const root = mkdtempSync(join(tmpdir(), 'modula-atlas-lib-test-'))
  try {
    const dir = join(root, 'services', 'greenfield-api', 'src', 'app')
    mkdirSync(dir, {recursive: true})
    writeFileSync(join(dir, 'register-fixture-routes.ts'), source)
    return extractSourceRoutes(root)
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
}

function routesByKey() {
  const routes = fixtureRoutes(FIXTURE)
  return new Map(routes.map(route => [`${route.method} ${route.path}`, route]))
}

test('wrapper-enforced auth is labelled authenticated, with capabilities', () => {
  const routes = routesByKey()
  const inventory = routes.get('GET /v1/moliboo/inventory')
  assert.ok(inventory, 'moliboo inventory route found')
  assert.equal(inventory.auth.sessionRequired, true)
  assert.equal(inventory.auth.sessionKind, 'legacy or bridged bearer session')
  assert.deepEqual(inventory.auth.capabilities, ['social:read'])
  assert.equal(inventory.auth.anonymousAllowed, false)
  assert.equal(inventory.ownership.accountScoped, true)

  const outfit = routes.get('POST /v1/moliboo/outfits')
  assert.ok(outfit, 'moliboo outfits route found')
  assert.equal(outfit.auth.sessionRequired, true)
  assert.deepEqual(outfit.auth.capabilities, ['profile:update'])

  const library = routes.get('GET /v1/gubic/library')
  assert.ok(library, 'gubic library route found')
  assert.equal(library.auth.sessionRequired, true)
  assert.equal(library.auth.sessionKind, 'greenfield bearer access session')
  assert.equal(library.ownership.accountScoped, true)
})

test('auth in a route config preValidation is labelled, with capability', () => {
  const routes = routesByKey()
  const socket = routes.get('GET /v1/messaging/socket')
  assert.ok(socket, 'messaging socket route found')
  assert.equal(socket.auth.sessionRequired, true)
  assert.equal(socket.auth.sessionKind, 'legacy or bridged bearer session')
  assert.deepEqual(socket.auth.capabilities, ['social:read'])
})

test('a service-signature wrapper keeps its build-service label', () => {
  const routes = routesByKey()
  const claims = routes.get('POST /v1/internal/build-service/claims')
  assert.ok(claims, 'build-service claims route found')
  assert.equal(claims.auth.sessionRequired, false)
  assert.equal(claims.auth.sessionKind, 'build-service id plus request signature')
  assert.equal(claims.auth.serviceAssertionRequired, true)
  assert.equal(claims.auth.anonymousAllowed, false)
})

test('public and optional-session routes are untouched', () => {
  const routes = routesByKey()
  const discover = routes.get('GET /v1/discover')
  assert.ok(discover, 'discover route found')
  assert.equal(discover.auth.sessionRequired, false)
  assert.equal(discover.auth.sessionKind, 'none')

  const search = routes.get('GET /v1/search')
  assert.ok(search, 'search route found')
  assert.equal(search.auth.sessionRequired, false)
  assert.equal(search.auth.optionalSession, true)
})

test('code-mapped UNAUTHENTICATED rejections are labelled authenticated', () => {
  const routes = routesByKey()
  const modules = routes.get('GET /v1/publisher/modules')
  assert.ok(modules, 'publisher modules route found')
  assert.equal(modules.auth.sessionRequired, true)
  assert.equal(modules.auth.sessionKind, 'greenfield bearer access session')
  assert.equal(modules.auth.anonymousAllowed, false)

  const signalling = routes.get('GET /v1/calls/:callId/signalling')
  assert.ok(signalling, 'calls signalling route found')
  assert.equal(signalling.auth.sessionRequired, true)
  assert.equal(signalling.auth.sessionKind, 'single-use signalling ticket (bearer session)')
  assert.equal(signalling.auth.anonymousAllowed, false)
})

test('service-assertion rejections keep their service label', () => {
  const routes = routesByKey()
  const backend = routes.get('GET /v1/backend/products/:productId/identity/context')
  assert.ok(backend, 'backend context route found')
  assert.equal(backend.auth.sessionRequired, false)
  assert.equal(backend.auth.sessionKind, 'signed service assertion')
  assert.equal(backend.auth.serviceAssertionRequired, true)
  assert.equal(backend.auth.anonymousAllowed, false)

  const action = routes.get('POST /v1/module-runtime/actions/:targetModuleId/:actionId/:version')
  assert.ok(action, 'module-runtime action route found')
  assert.equal(action.auth.sessionRequired, false)
  assert.equal(action.auth.sessionKind, 'module backend bearer token plus HMAC signature')
  assert.equal(action.auth.serviceAssertionRequired, true)
  assert.equal(action.auth.anonymousAllowed, false)
})

test('an ordinary header read does not relabel a bearer route as signed ingress', () => {
  const routes = routesByKey()
  const invoke = routes.get('POST /v1/modules/:moduleId/functions/:functionId/:version/invoke')
  assert.ok(invoke, 'function invoke route found')
  assert.equal(invoke.auth.sessionRequired, true)
  assert.equal(invoke.auth.serviceAssertionRequired, false)
  assert.equal(invoke.auth.anonymousAllowed, false)
  assert.equal(invoke.ownership.accountScoped, true)
})

test('local registration helpers resolve literal calls in their own scope only', () => {
  const routes = fixtureRoutes(`
function register(app) {
  const mount = (name, path, run, unused) => {
    app.get(path, {schema: {params: {}}}, async request => run(request.params))
  }
  mount('info', '/v1/items/:id', id => service.read(id), () => service.erase())
  mount('unknown', dynamic, () => service.dynamic())
  mount('expression', \`/v1/dynamic/\${value}\`, () => service.dynamic())
  router.mount('foreign', '/v1/foreign', () => service.unrelated())
  function post(path) { app.post(path, async () => service.save()) }
  post('/v1/save')
  function nested(mount) { mount('other', '/v1/wrong') }
}
function elsewhere(mount) { mount('wrong', '/v1/other') }
`)
  assert.deepEqual(routes.map(r => [r.method, r.path]), [['GET', '/v1/items/:id'], ['POST', '/v1/save']])
  assert.deepEqual(routes[0].serviceCalls, ['service.read'])
  assert.match(routes[0].configExpression, /params/)
  assert.equal(routes[0].line, 6)
  assert.equal(routes[0].auth.anonymousAllowed, true)
})

test('all admin content registrations retain their own method, service, schema and authentication', () => {
  const source = readFileSync(new URL('../../services/greenfield-api/src/app/register-admin-content-routes.ts', import.meta.url), 'utf8')
  const routes = fixtureRoutes(source)
  assert.equal(routes.length, 22)
  assert.equal(new Set(routes.map(route => route.method + ' ' + route.path)).size, 22)
  assert.equal(routes.filter(route => route.method === 'GET').length, 10)
  assert.equal(routes.filter(route => route.method === 'POST').length, 12)
  for (const route of routes) {
    assert.match(route.path, /^\/v1\/admin\/content\//)
    assert.equal(route.auth.adminRequired, true)
    assert.equal(route.auth.sessionRequired, true)
    assert.equal(route.auth.anonymousAllowed, false)
    assert.match(route.configExpression, /schema:/)
    assert.equal(route.serviceCalls.filter(value => value.startsWith('service.')).length, 1)
    assert.match(source.split('\n')[route.line - 1].trim(), /^(list|getOne|mutate)\(/)
  }
  const remove = routes.find(route => route.path === '/v1/admin/content/posts/:postId/remove')
  assert.equal(remove.method, 'POST')
  assert.deepEqual(remove.serviceCalls, ['service.removePost'])
  assert.match(remove.configExpression, /adminWriteConfig/)
})
