import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
// The Builder dashboard is static files with no test runner of its own.
// This suite loads builder.js in a vm with a strict DOM shim (the same
// shape as the newsroom composer test) and a stubbed ModulaCentre.api
// that records every call, so the tests can prove each action on the
// page calls the real endpoint with the right path and payload —
// without ever touching the network or a real account.
const dir = path.dirname(fileURLToPath(import.meta.url))
const html = readFileSync(path.join(dir, '..', 'builder.html'), 'utf8')
const script = readFileSync(path.join(dir, '..', 'builder.js'), 'utf8')

const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map(match => match[1]))

function makeElement (tagName, id) {
  const classes = new Set()
  const el = {
    tagName: (tagName || 'div').toLowerCase(),
    id: id || '',
    children: [],
    hidden: false,
    disabled: false,
    value: '',
    _text: '',
    className: '',
    style: {},
    _parent: null,
    _handlers: new Map(),
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      toggle: (name, force) => {
        if (force === undefined) classes.has(name) ? classes.delete(name) : classes.add(name)
        else if (force) classes.add(name)
        else classes.delete(name)
      },
      contains: name => classes.has(name),
    },
    appendChild (child) {
      child._parent = el
      el.children.push(child)
      return child
    },
    append (...nodes) {
      for (const node of nodes) el.appendChild(node)
      return el
    },
    remove () {
      if (!el._parent) return
      el._parent.children = el._parent.children.filter(child => child !== el)
      el._parent = null
    },
    addEventListener (type, fn) {
      if (!el._handlers.has(type)) el._handlers.set(type, [])
      el._handlers.get(type).push(fn)
    },
    querySelector (selector) {
      const tag = selector.replace(/\[.*$/, '')
      for (const child of el.children) {
        if (child.tagName === tag) return child
        const found = child.querySelector(selector)
        if (found) return found
      }
      return null
    },
    querySelectorAll () { return [] },
    fire (type, event) {
      const handlers = el._handlers.get(type) || []
      let result
      for (const fn of handlers) result = fn(event || {})
      if (el._parent) el._parent.fire(type, event)
      return result
    },
  }
  let inner = ''
  Object.defineProperty(el, 'innerHTML', {
    get: () => inner,
    set: value => {
      inner = value
      el.children = []
    },
  })
  // textContent aggregates children, like the real DOM: the dashboard builds
  // list items by appending nodes, never by setting the parent's text.
  Object.defineProperty(el, 'textContent', {
    get: () => el._text + el.children.map(child => child.textContent).join(''),
    set: value => { el._text = value },
  })
  return el
}

/** Load builder.js in a fresh vm context with a strict DOM shim. */
function loadPage (apiStub, {signedIn = true} = {}) {
  const elements = new Map()
  const document = {
    getElementById (id) {
      if (!htmlIds.has(id)) throw new Error(`builder.js asked for #${id}, which builder.html does not have`)
      if (!elements.has(id)) elements.set(id, makeElement('div', id))
      return elements.get(id)
    },
    createElement: tag => makeElement(tag),
    querySelectorAll: () => [],
  }
  const calls = []
  const ModulaCentre = {
    isSignedIn: () => signedIn,
    isRemembered: () => false,
    refreshAccess: async () => false,
    clearTokens: () => {},
    setTokens: () => {},
    isUnreachable: error => error instanceof TypeError,
    NOT_READY_ADMIN: 'Admin sending is not switched on yet.',
    api: async (path, options) => {
      calls.push({path, method: options?.method || 'GET', body: options?.body})
      return apiStub(path, options)
    },
  }
  const context = vm.createContext({
    document,
    ModulaCentre,
    Date: FrozenDate,
    fetch: async () => ({ok: false}),
    console,
    setTimeout,
    clearTimeout,
  })
  vm.runInContext(script, context, {filename: 'builder.js'})
  const flush = async () => {
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve))
  }
  const get = id => document.getElementById(id)
  return {document, calls, flush, get}
}

const NOW = '2026-12-01T12:00:00.000Z'

// builder.js reads the wall clock: codeStatus() compares a code's
// expiresAt against Date.now(). Left unfrozen, fixtures age out as real
// time passes -- the CODE fixture below rendered Expired from
// 2026-12-31T00:00:00Z on, failing the codes test on every branch.
// loadPage hands the vm this Date instead: the no-argument constructor
// and Date.now() are pinned to NOW, while parsing and formatting behave
// exactly as the real Date, so every time-dependent assertion in this
// file is deterministic forever.
class FrozenDate extends Date {
  constructor (...args) {
    super(...(args.length ? args : [Date.parse(NOW)]))
  }

  static now () {
    return Date.parse(NOW)
  }
}

const ENROLMENT = {
  programmeMembershipId: 'pm-1',
  accountId: 'acc-1',
  organisationId: null,
  state: 'PENDING',
  stateReason: null,
  startedAt: null,
  endedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
}

const DRAFT = {
  draftId: 'draft-1',
  ownerAccountId: 'acc-1',
  moduleId: 'modula.example',
  version: '0.1.0',
  title: 'Example module',
  status: 'in_review',
  packageSha256: 'abcdef0123456789',
  templatePin: 'v1:deadbeef',
  templateSourceCommit: 'deadbeef',
  releaseId: null,
  reviews: [],
  createdAt: NOW,
  updatedAt: NOW,
}

const PUBLISHER = {
  publisherId: 'pub-1',
  displayName: 'Example Publisher',
  website: null,
  status: 'pending',
  trustLevel: 'untrustedManifest',
  verifiedAt: null,
  suspendedAt: null,
  revokedAt: null,
  namespaces: [{namespace: 'example.test', verified: false}],
  owners: [{ownerType: 'ACCOUNT', accountId: 'acc-1', organisationId: null}],
  createdAt: NOW,
  updatedAt: NOW,
}

const ORGANISATION = {
  organisationId: 'org-1',
  slug: 'example-team',
  displayName: 'Example Team',
  status: 'ACTIVE',
  createdByAccountId: 'acc-1',
  memberCount: 2,
  invitedMemberCount: 1,
  roles: ['OWNER', 'DEVELOPER'],
  createdAt: NOW,
  updatedAt: NOW,
}

const PRODUCT = {
  productId: 'example.test.product',
  publisherId: 'pub-1',
  ownerAccountId: 'acc-1',
  ownerOrganisationId: null,
  kind: 'module',
  displayName: 'Example Product',
  description: 'A product',
  visibility: 'BETA',
  state: 'DRAFT',
  createdAt: NOW,
  updatedAt: NOW,
}

const CODE = {
  codeId: 'code-1',
  productId: 'example.test.product',
  releaseId: null,
  maxUses: 5,
  uses: 2,
  maxAccounts: 5,
  expiresAt: '2026-12-31T00:00:00.000Z',
  revokedAt: null,
  createdAt: NOW,
}

/** Every list endpoint answers with an empty page, except where a test overrides. */
function emptyLists (path) {
  if (path.startsWith('/v1/admin/developer/programme')) return {items: [], nextCursor: null, hasMore: false}
  if (path.startsWith('/v1/admin/forge/reviews')) return {items: [], total: 0}
  if (path.startsWith('/v1/admin/developer/publishers')) return {items: [], nextCursor: null, hasMore: false}
  if (path.startsWith('/v1/admin/developer/organisations')) return {items: [], nextCursor: null, hasMore: false}
  if (path.startsWith('/v1/admin/developer/products')) return {items: [], nextCursor: null, hasMore: false}
  if (path.startsWith('/v1/admin/developer/codes')) {
    const error = new Error('Not found')
    error.status = 404
    throw error
  }
  throw new Error(`unexpected call ${path}`)
}

function buttonWithText (row, text) {
  const found = []
  const walk = el => {
    for (const child of el.children) {
      if (child.tagName === 'button' && child.textContent === text) found.push(child)
      walk(child)
    }
  }
  walk(row)
  return found[0]
}

test('dashboard page wires every control the script needs', () => {
  const referenced = new Set([...script.matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]))
  assert.ok(referenced.size > 20, `expected many referenced ids, got ${referenced.size}`)
  for (const id of referenced) assert.ok(htmlIds.has(id), `builder.js references #${id} but builder.html has no such id`)
  assert.match(html, /<script src="\/common\.js\?v=[^"]+"/)
  assert.match(html, /<script src="\/builder\.js\?v=[^"]+"/)
  assert.doesNotMatch(script, /api\.modula\.digital/, 'the API base lives in common.js, not the dashboard')
  const fetches = [...script.matchAll(/fetch\(([^)]*)\)/g)].map(match => match[1])
  assert.deepEqual(fetches, ["'/health.json', {cache: 'no-store'}"])
  // The nav links the dashboard from the admin pages, and the dashboard links back.
  for (const target of ['/', '/send.html', '/triggers.html', '/newsroom.html', '/builder.html', '/status.html']) {
    assert.ok(html.includes(`href="${target}"`), `builder.html nav is missing ${target}`)
  }
})

test('enrolments list renders and approve/suspend call the PATCH endpoint', async () => {
  const page = loadPage(async path => {
    if (path.startsWith('/v1/admin/developer/programme')) return {items: [ENROLMENT], nextCursor: null, hasMore: false}
    return emptyLists(path)
  })
  await page.flush()
  assert.equal(page.get('signin-card').hidden, true)
  assert.equal(page.get('enrolments-card').hidden, false)
  const list = page.get('enrolments-list')
  assert.equal(list.children.length, 1)
  assert.match(list.children[0].textContent, /Account acc-1/)
  assert.match(list.children[0].textContent, /PENDING/)
  const row = list.children[0]
  await buttonWithText(row, 'Approve').fire('click')
  await page.flush()
  // Approving a second enrolment row proves the payload, not just the path.
  const approveCall = page.calls.find(call => call.method === 'PATCH')
  assert.ok(approveCall, 'expected a PATCH call')
  assert.equal(approveCall.path, '/v1/admin/developer/programme/acc-1')
  assert.deepEqual(JSON.parse(JSON.stringify(approveCall.body)), {state: 'ACTIVE'})
  assert.match(page.get('enrolments-status').textContent, /is now ACTIVE/)
  // Suspend, with a reason, from the same row.
  const reasonInput = row.querySelector('input')
  reasonInput.value = 'Needs a second look'
  await buttonWithText(row, 'Suspend').fire('click')
  await page.flush()
  const suspendCall = page.calls.filter(call => call.method === 'PATCH')[1]
  assert.equal(suspendCall.path, '/v1/admin/developer/programme/acc-1')
  assert.deepEqual(JSON.parse(JSON.stringify(suspendCall.body)), {state: 'SUSPENDED', reason: 'Needs a second look'})
})

test('enrolment state filter is sent as a query parameter', async () => {
  const page = loadPage(async path => {
    if (path.startsWith('/v1/admin/developer/programme')) return {items: [], nextCursor: null, hasMore: false}
    return emptyLists(path)
  })
  await page.flush()
  page.get('enrolments-state-filter').value = 'PENDING'
  await page.get('enrolments-state-filter').fire('change')
  await page.flush()
  const programmeCalls = page.calls.filter(call => call.path.startsWith('/v1/admin/developer/programme'))
  assert.ok(programmeCalls.length >= 2, 'expected a reload after the filter change')
  assert.match(programmeCalls[programmeCalls.length - 1].path, /state=PENDING/)
  assert.match(programmeCalls[programmeCalls.length - 1].path, /limit=20/)
})

test('enrolments load-more appends the next page', async () => {
  const second = {...ENROLMENT, programmeMembershipId: 'pm-2', accountId: 'acc-2'}
  const page = loadPage(async path => {
    if (path.startsWith('/v1/admin/developer/programme') && !path.includes('cursor=')) return {items: [ENROLMENT], nextCursor: 'c1', hasMore: true}
    if (path.startsWith('/v1/admin/developer/programme')) return {items: [second], nextCursor: null, hasMore: false}
    return emptyLists(path)
  })
  await page.flush()
  assert.equal(page.get('enrolments-more-btn').hidden, false)
  await page.get('enrolments-more-btn').fire('click')
  await page.flush()
  assert.equal(page.get('enrolments-list').children.length, 2)
  assert.match(page.get('enrolments-list').children[1].textContent, /Account acc-2/)
  assert.equal(page.get('enrolments-more-btn').hidden, true)
})

test('a missing step-3 list says so instead of inventing rows', async () => {
  const page = loadPage(async path => {
    const error = new Error('Not found')
    error.status = 404
    throw error
  })
  await page.flush()
  // These messages are set via innerHTML (static strings, no user data),
  // so assert on the markup, not on textContent — the shim's textContent
  // only aggregates appended child nodes, like the real DOM's would
  // for element children but not for an innerHTML string.
  assert.match(page.get('enrolments-list').innerHTML, /step-3 update/)
  assert.match(page.get('reviews-list').innerHTML, /step-3 update/)
  assert.match(page.get('publishers-list').innerHTML, /step-3 update/)
  assert.match(page.get('products-list').innerHTML, /step-3 update/)
})

test('review queue renders the empty state and approve needs two clicks', async () => {
  const page = loadPage(async path => {
    if (path === '/v1/admin/forge/reviews') return {items: [DRAFT], total: 1}
    if (path.startsWith('/v1/admin/forge/reviews/')) return DRAFT
    return emptyLists(path)
  })
  await page.flush()
  const list = page.get('reviews-list')
  assert.equal(list.children.length, 1)
  assert.match(list.children[0].textContent, /modula\.example@0\.1\.0/)
  assert.match(list.children[0].textContent, /in_review/)
  const approve = buttonWithText(list.children[0], 'Approve')
  await approve.fire('click')
  await page.flush()
  assert.ok(!page.calls.some(call => call.path.includes('/approve')), 'the first click only arms the button')
  assert.equal(approve.textContent, 'Click again to approve')
  await approve.fire('click')
  await page.flush()
  const call = page.calls.find(call => call.path.includes('/approve'))
  assert.ok(call, 'expected the approve call on the second click')
  assert.equal(call.path, '/v1/admin/forge/reviews/draft-1/approve')
  assert.equal(call.method, 'POST')
  assert.match(page.get('reviews-status').textContent, /approved/)
})

test('reject without a reason makes no call; with a reason it calls the endpoint', async () => {
  const page = loadPage(async path => {
    if (path === '/v1/admin/forge/reviews') return {items: [DRAFT], total: 1}
    if (path.startsWith('/v1/admin/forge/reviews/')) return DRAFT
    return emptyLists(path)
  })
  await page.flush()
  const row = page.get('reviews-list').children[0]
  const reject = buttonWithText(row, 'Reject')
  await reject.fire('click')
  await page.flush()
  await reject.fire('click')
  await page.flush()
  assert.ok(!page.calls.some(call => call.path.includes('/reject')), 'reject without a reason must not call the API')
  assert.match(page.get('reviews-status').textContent, /reason is required/)
  row.querySelector('input').value = 'Generated code does not match the draft'
  await reject.fire('click')
  await page.flush()
  await reject.fire('click')
  await page.flush()
  const call = page.calls.find(call => call.path.includes('/reject'))
  assert.ok(call, 'expected the reject call once a reason was given')
  assert.equal(call.path, '/v1/admin/forge/reviews/draft-1/reject')
  assert.deepEqual(JSON.parse(JSON.stringify(call.body)), {reason: 'Generated code does not match the draft'})
})

test('empty review queue renders the empty state', async () => {
  const page = loadPage(async path => emptyLists(path))
  await page.flush()
  // Empty state is a static innerHTML string (see the step-3 test above).
  assert.match(page.get('reviews-list').innerHTML, /Review queue is empty/)
})

test('publishers list renders namespaces and verify calls the endpoint', async () => {
  const page = loadPage(async path => {
    if (path.startsWith('/v1/admin/developer/publishers')) return {items: [PUBLISHER], nextCursor: null, hasMore: false}
    if (path.startsWith('/v1/admin/developer/namespaces/')) return {namespace: 'example.test'}
    return emptyLists(path)
  })
  await page.flush()
  const list = page.get('publishers-list')
  assert.equal(list.children.length, 1)
  assert.match(list.children[0].textContent, /Example Publisher/)
  assert.match(list.children[0].textContent, /example\.test/)
  assert.match(list.children[0].textContent, /unverified/)
  await buttonWithText(list.children[0], 'Verify').fire('click')
  await page.flush()
  const call = page.calls.find(call => call.path.includes('/verify'))
  assert.ok(call, 'expected the verify call')
  assert.equal(call.path, '/v1/admin/developer/namespaces/example.test/verify')
  assert.equal(call.method, 'POST')
  assert.match(page.get('publishers-status').textContent, /verified/)
})

test('organisations list renders member counts and roles', async () => {
  const page = loadPage(async path => {
    if (path.startsWith('/v1/admin/developer/organisations')) return {items: [ORGANISATION], nextCursor: null, hasMore: false}
    return emptyLists(path)
  })
  await page.flush()
  const list = page.get('organisations-list')
  assert.equal(list.children.length, 1)
  assert.match(list.children[0].textContent, /Example Team/)
  assert.match(list.children[0].textContent, /2 members/)
  assert.match(list.children[0].textContent, /1 invited/)
  assert.match(list.children[0].textContent, /OWNER, DEVELOPER/)
})

test('products list renders and visibility/state filters are sent', async () => {
  const page = loadPage(async path => {
    if (path.startsWith('/v1/admin/developer/products')) return {items: [PRODUCT], nextCursor: null, hasMore: false}
    return emptyLists(path)
  })
  await page.flush()
  const list = page.get('products-list')
  assert.equal(list.children.length, 1)
  assert.match(list.children[0].textContent, /Example Product/)
  assert.match(list.children[0].textContent, /BETA · DRAFT/)
  page.get('products-visibility-filter').value = 'BETA'
  await page.get('products-visibility-filter').fire('change')
  await page.flush()
  page.get('products-state-filter').value = 'DRAFT'
  await page.get('products-state-filter').fire('change')
  await page.flush()
  const productCalls = page.calls.filter(call => call.path.startsWith('/v1/admin/developer/products'))
  assert.match(productCalls[productCalls.length - 1].path, /visibility=BETA/)
  assert.match(productCalls[productCalls.length - 1].path, /state=DRAFT/)
})

test('codes section says step 6 is pending when the endpoint 404s', async () => {
  const page = loadPage(async path => emptyLists(path))
  await page.flush()
  assert.equal(page.get('codes-pending').hidden, false)
  assert.match(page.get('codes-pending').textContent, /step 6/)
  assert.equal(page.get('codes-list').children.length, 0)
  assert.ok(!page.calls.some(call => call.path.includes('/revoke')), 'no revoke is possible while the endpoint is missing')
})

test('codes list renders usage counts without a plaintext code, and revoke calls the endpoint', async () => {
  const expired = {...CODE, codeId: 'code-2', uses: 5, maxUses: 5, expiresAt: '2026-01-01T00:00:00.000Z'}
  const page = loadPage(async path => {
    if (path.startsWith('/v1/admin/developer/codes') && !path.includes('/revoke')) return {items: [CODE, expired], nextCursor: null, hasMore: false}
    if (path.includes('/revoke')) return {codeId: 'code-1'}
    return emptyLists(path)
  })
  await page.flush()
  assert.equal(page.get('codes-pending').hidden, true)
  const list = page.get('codes-list')
  assert.equal(list.children.length, 2)
  assert.match(list.children[0].textContent, /Code code-1/)
  assert.match(list.children[0].textContent, /2 of 5 uses/)
  assert.match(list.children[0].textContent, /Active/)
  assert.match(list.children[1].textContent, /Expired/)
  assert.doesNotMatch(list.textContent, /MOD-/, 'no plaintext code is ever rendered')
  const revoke = buttonWithText(list.children[0], 'Revoke')
  await revoke.fire('click')
  await page.flush()
  await revoke.fire('click')
  await page.flush()
  const call = page.calls.find(call => call.path.includes('/revoke'))
  assert.ok(call, 'expected the revoke call on the second click')
  assert.equal(call.path, '/v1/admin/developer/codes/code-1/revoke')
  assert.equal(call.method, 'POST')
})

test('a non-admin sees the admin-only card', async () => {
  const page = loadPage(async () => {
    const error = new Error('Admin access required')
    error.status = 403
    throw error
  })
  await page.flush()
  assert.equal(page.get('admin-only-card').hidden, false)
  assert.equal(page.get('enrolments-card').hidden, true)
  assert.equal(page.get('reviews-card').hidden, true)
  assert.equal(page.get('publishers-card').hidden, true)
  assert.equal(page.get('products-card').hidden, true)
  assert.equal(page.get('codes-card').hidden, true)
  assert.equal(page.get('forge-draft-card').hidden, true)
})

const FORGE_DRAFT_BODY = {
  moduleId: 'digital.modula.newsroom',
  version: '1.0.0',
  name: 'Newsroom',
  description: 'The Modula mail editor as a module — compose announcements, release notes and the Morning Paper in the approved black-and-white design, delivered to installers as In-Mail threads and email.',
  permissions: [
    {permission: 'records:module.digital.modula.newsroom.editions:read', reason: 'Newsroom reads its own edition drafts.'},
    {permission: 'records:module.digital.modula.newsroom.editions:write', reason: 'Newsroom saves edition drafts.'},
  ],
  collections: [{id: 'editions', title: 'Editions'}],
  functions: [
    {id: 'compose-edition', title: 'Compose edition', executionMode: 'server', mutating: true},
    {id: 'preview-edition', title: 'Preview edition', executionMode: 'server', mutating: false},
  ],
  newsroom: [
    {editorId: 'newsroom-announcements', title: 'Announcements', kind: 'announcement', audience: 'module-installers', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
    {editorId: 'newsroom-release-notes', title: 'Release notes', kind: 'release-note', audience: 'module-installers', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
    {editorId: 'newsroom-paper', title: 'Morning Paper', kind: 'paper', audience: 'everyone', blocks: ['headline', 'standfirst', 'story', 'summary', 'button']},
  ],
  sourceRepository: 'modula-mod/modula-newsroom',
}

const FORGE_CREATED = {
  draftId: 'draft-newsroom-1',
  ownerAccountId: 'acc-1',
  moduleId: 'digital.modula.newsroom',
  version: '1.0.0',
  title: 'Newsroom',
  status: 'draft',
  packageSha256: null,
  templatePin: null,
  templateSourceCommit: null,
  releaseId: null,
  reviews: [],
  createdAt: NOW,
  updatedAt: NOW,
}

const FORGE_GENERATED = {
  ...FORGE_CREATED,
  status: 'generated',
  packageSha256: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899',
  templatePin: 'v3:0123456789abcdef',
  generatedManifest: {
    contributions: {
      routes: [{id: 'digital.modula.newsroom.route.home', title: 'Newsroom'}],
      functions: [
        {id: 'digital.modula.newsroom.function.compose-edition', title: 'Compose edition'},
        {id: 'digital.modula.newsroom.function.preview-edition', title: 'Preview edition'},
      ],
      newsroom: [
        {editorId: 'newsroom-announcements', title: 'Announcements', kind: 'announcement'},
        {editorId: 'newsroom-release-notes', title: 'Release notes', kind: 'release-note'},
        {editorId: 'newsroom-paper', title: 'Morning Paper', kind: 'paper'},
      ],
    },
  },
}

const FORGE_VALIDATED = {
  ...FORGE_GENERATED,
  status: 'validated',
  validation: {
    passed: true,
    checks: [
      {id: 'mp02-contract', passed: true, failures: []},
      {id: 'module-standard', passed: true, failures: []},
      {id: 'permission-scheme', passed: true, failures: []},
      {id: 'size-limits', passed: true, failures: []},
      {id: 'generated-module-tests', passed: true, failures: []},
      {id: 'signature-readiness', passed: true, failures: []},
    ],
  },
}

/** Run the forge create step and return the loaded page. */
async function forgePageAfterCreate (apiStub) {
  const page = loadPage(apiStub)
  await page.flush()
  await page.get('forge-create-btn').fire('click')
  await page.flush()
  return page
}

test('forge draft section is admin-gated and starts with create only', async () => {
  const page = loadPage(async path => emptyLists(path))
  await page.flush()
  assert.equal(page.get('forge-draft-card').hidden, false)
  assert.equal(page.get('forge-create-btn').disabled, false)
  assert.equal(page.get('forge-generate-btn').disabled, true)
  assert.equal(page.get('forge-validate-btn').disabled, true)
  assert.equal(page.get('forge-submit-btn').disabled, true)
  // A step button before any draft makes no call.
  await page.get('forge-generate-btn').fire('click')
  await page.flush()
  await page.get('forge-validate-btn').fire('click')
  await page.flush()
  await page.get('forge-submit-btn').fire('click')
  await page.flush()
  assert.ok(!page.calls.some(call => call.path.startsWith('/v1/forge/')), 'no forge call before a draft exists')
})

test('forge create sends the step-9 Newsroom payload and cannot create twice', async () => {
  const page = await forgePageAfterCreate(async path => {
    if (path === '/v1/forge/drafts') return FORGE_CREATED
    return emptyLists(path)
  })
  const creates = page.calls.filter(call => call.path === '/v1/forge/drafts' && call.method === 'POST')
  assert.equal(creates.length, 1, 'expected exactly one create call')
  assert.deepEqual(JSON.parse(JSON.stringify(creates[0].body)), FORGE_DRAFT_BODY)
  assert.match(page.get('forge-draft-result').textContent, /draft-newsroom-1/)
  assert.match(page.get('forge-draft-status').textContent, /Draft created: draft-newsroom-1/)
  assert.equal(page.get('forge-create-btn').disabled, true)
  assert.equal(page.get('forge-generate-btn').disabled, false)
  assert.equal(page.get('forge-validate-btn').disabled, true)
  assert.equal(page.get('forge-submit-btn').disabled, true)
  // Second click is a no-op: the guard is the session state, not just the button.
  await page.get('forge-create-btn').fire('click')
  await page.flush()
  assert.equal(page.calls.filter(call => call.path === '/v1/forge/drafts' && call.method === 'POST').length, 1, 'a second create must not call the API')
})

test('forge create 409 stops the step without a second draft', async () => {
  const page = loadPage(async path => {
    if (path === '/v1/forge/drafts') {
      const error = new Error('Conflict')
      error.status = 409
      throw error
    }
    return emptyLists(path)
  })
  await page.flush()
  await page.get('forge-create-btn').fire('click')
  await page.flush()
  assert.match(page.get('forge-draft-status').textContent, /409/)
  assert.match(page.get('forge-draft-status').textContent, /already exists/)
  assert.equal(page.calls.filter(call => call.path === '/v1/forge/drafts').length, 1)
  // The step stopped: generate stays disabled and was never called.
  assert.equal(page.get('forge-generate-btn').disabled, true)
  assert.ok(!page.calls.some(call => call.path.includes('/generate')))
})

test('forge generate renders the package hash, template pin and newsroom editors', async () => {
  const page = await forgePageAfterCreate(async path => {
    if (path === '/v1/forge/drafts') return FORGE_CREATED
    if (path.endsWith('/generate')) return FORGE_GENERATED
    return emptyLists(path)
  })
  await page.get('forge-generate-btn').fire('click')
  await page.flush()
  const call = page.calls.find(call => call.path.includes('/generate'))
  assert.ok(call, 'expected the generate call')
  assert.equal(call.path, '/v1/forge/drafts/draft-newsroom-1/generate')
  assert.equal(call.method, 'POST')
  assert.deepEqual(JSON.parse(JSON.stringify(call.body)), {})
  const result = page.get('forge-draft-result').textContent
  assert.match(result, /aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899/)
  assert.match(result, /v3:0123456789abcdef/)
  assert.match(result, /Contribution groups: routes, functions, newsroom/)
  assert.match(result, /newsroom-announcements/)
  assert.match(result, /newsroom-release-notes/)
  assert.match(result, /newsroom-paper/)
  assert.doesNotMatch(result, /FAILURE/)
  assert.equal(page.get('forge-validate-btn').disabled, false)
  assert.equal(page.get('forge-submit-btn').disabled, true)
})

test('forge generate without a newsroom group is a failure and blocks validate', async () => {
  const withoutNewsroom = {
    ...FORGE_GENERATED,
    generatedManifest: {contributions: {routes: [{id: 'digital.modula.newsroom.route.home'}]}},
  }
  const page = await forgePageAfterCreate(async path => {
    if (path === '/v1/forge/drafts') return FORGE_CREATED
    if (path.endsWith('/generate')) return withoutNewsroom
    return emptyLists(path)
  })
  await page.get('forge-generate-btn').fire('click')
  await page.flush()
  const result = page.get('forge-draft-result').textContent
  assert.match(result, /FAILURE: the generated manifest has no newsroom contribution group/)
  assert.match(result, /Contribution groups: routes/)
  assert.match(page.get('forge-draft-status').textContent, /without the newsroom group/)
  assert.equal(page.get('forge-validate-btn').disabled, true)
  await page.get('forge-validate-btn').fire('click')
  await page.flush()
  assert.ok(!page.calls.some(call => call.path.includes('/validate')), 'validate must not run after a missing-newsroom generate')
})

test('forge validate renders all six checks and submit refreshes the review queue', async () => {
  const submitted = {...FORGE_VALIDATED, status: 'in_review'}
  const page = loadPage(async path => {
    if (path === '/v1/forge/drafts') return FORGE_CREATED
    if (path.endsWith('/generate')) return FORGE_GENERATED
    if (path.endsWith('/validate')) return FORGE_VALIDATED
    if (path.endsWith('/submit-for-review')) return submitted
    if (path === '/v1/admin/forge/reviews') {
      return {items: [{...DRAFT, draftId: 'draft-newsroom-1', moduleId: 'digital.modula.newsroom', version: '1.0.0', title: 'Newsroom'}], total: 1}
    }
    return emptyLists(path)
  })
  await page.flush()
  const reviewsBefore = page.calls.filter(call => call.path === '/v1/admin/forge/reviews').length
  await page.get('forge-create-btn').fire('click')
  await page.flush()
  await page.get('forge-generate-btn').fire('click')
  await page.flush()
  await page.get('forge-validate-btn').fire('click')
  await page.flush()
  const validateCall = page.calls.find(call => call.path.includes('/validate'))
  assert.ok(validateCall, 'expected the validate call')
  assert.equal(validateCall.path, '/v1/forge/drafts/draft-newsroom-1/validate')
  const result = page.get('forge-draft-result').textContent
  assert.match(result, /Validation passed: yes/)
  assert.match(result, /Checks passed: 6 of 6/)
  for (const id of ['mp02-contract', 'module-standard', 'permission-scheme', 'size-limits', 'generated-module-tests', 'signature-readiness']) {
    assert.match(result, new RegExp(`Check ${id}: passed`))
  }
  assert.match(page.get('forge-draft-status').textContent, /Validated 6\/6/)
  assert.equal(page.get('forge-submit-btn').disabled, false)
  await page.get('forge-submit-btn').fire('click')
  await page.flush()
  await page.flush()
  const submitCall = page.calls.find(call => call.path.includes('/submit-for-review'))
  assert.ok(submitCall, 'expected the submit call')
  assert.equal(submitCall.path, '/v1/forge/drafts/draft-newsroom-1/submit-for-review')
  assert.equal(submitCall.method, 'POST')
  assert.match(page.get('forge-draft-result').textContent, /Step 4 — Submit for review/)
  assert.match(page.get('forge-draft-status').textContent, /Submitted for review/)
  // The queue was refreshed after submit, so the new draft is listed.
  const reviewsAfter = page.calls.filter(call => call.path === '/v1/admin/forge/reviews').length
  assert.ok(reviewsAfter > reviewsBefore, 'expected a queue refresh after submit')
  assert.match(page.get('reviews-list').textContent, /digital\.modula\.newsroom@1\.0\.0/)
  assert.equal(page.get('forge-submit-btn').disabled, true)
  assert.equal(page.get('forge-create-btn').disabled, true)
})
