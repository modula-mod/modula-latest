import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
// The preview payload comes from the REAL render path: the API-side
// renderNewsroomEdition + forceDarkPreview, the same functions the compose
// API's preview endpoint calls. The test never touches the network and
// never executes a test-send against a real address: ModulaCentre.api is
// stubbed, and the stub records every call so the tests can prove a send
// was (or was not) attempted.
import {forceDarkPreview, renderNewsroomEdition} from '../../greenfield-api/src/mail/newsroom.ts'

const dir = path.dirname(fileURLToPath(import.meta.url))
const html = readFileSync(path.join(dir, '..', 'newsroom.html'), 'utf8')
const script = readFileSync(path.join(dir, '..', 'newsroom.js'), 'utf8')

const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map(match => match[1]))

function makeElement(tagName, id) {
  const classes = new Set()
  const el = {
    tagName: (tagName || 'div').toLowerCase(),
    id: id || '',
    children: [],
    hidden: false,
    disabled: false,
    value: '',
    _text: '',
    srcdoc: '',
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
  // textContent aggregates children, like the real DOM: the composer builds
  // list items by appending nodes, never by setting the parent's text.
  Object.defineProperty(el, 'textContent', {
    get: () => el._text + el.children.map(child => child.textContent).join(''),
    set: value => { el._text = value },
  })
  return el
}

/** Load newsroom.js in a fresh vm context with a strict DOM shim. */
function loadPage (apiStub, {signedIn = true} = {}) {
  const elements = new Map()
  const document = {
    getElementById (id) {
      if (!htmlIds.has(id)) throw new Error(`newsroom.js asked for #${id}, which newsroom.html does not have`)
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
    fetch: async () => ({ok: false}),
    console,
    setTimeout,
    clearTimeout,
  })
  vm.runInContext(script, context, {filename: 'newsroom.js'})
  const flush = async () => {
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve))
  }
  const get = id => document.getElementById(id)
  return {document, calls, flush, get}
}

const EDITION = {
  editionId: 'newsroom-test-1',
  kind: 'announcement',
  status: 'draft',
  authorAccountId: 'admin-1',
  moduleId: null,
  headline: 'Modula ships the morning paper',
  subject: 'The morning paper',
  standfirst: 'Your news, in the Modula design.',
  blocks: [
    {type: 'headline', text: 'Modula ships the morning paper'},
    {type: 'standfirst', text: 'Your news, in the Modula design.'},
    {type: 'story', text: 'First paragraph of the story.'},
    {type: 'summary', rows: ['5 people liked your posts', '2 new followers']},
    {type: 'button', label: 'Open Modula', url: 'https://modula.digital/'},
  ],
  audience: 'everyone',
  scheduledFor: null,
  testSentAt: null,
  sentAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
  sends: {total: 0, queued: 0, failed: 0, claimed: 0},
}

function realPreview (edition) {
  const rendered = renderNewsroomEdition(edition.blocks, {subject: edition.subject, webUrl: 'https://modula.digital'})
  return {editionId: edition.editionId, subject: rendered.subject, textBody: rendered.textBody, htmlBody: rendered.htmlBody, htmlBodyDark: forceDarkPreview(rendered.htmlBody)}
}

test('composer page wires every control the script needs', () => {
  const referenced = new Set([...script.matchAll(/\$\('([^']+)'\)/g)].map(match => match[1]))
  assert.ok(referenced.size > 20, `expected many referenced ids, got ${referenced.size}`)
  for (const id of referenced) assert.ok(htmlIds.has(id), `newsroom.js references #${id} but newsroom.html has no such id`)
  assert.match(html, /<script src="\/common\.js\?v=[^"]+"/)
  assert.match(html, /<script src="\/newsroom\.js\?v=[^"]+"/)
  // No theme, colour or font pickers, no free-HTML editing: the editor only
  // offers the design's own blocks.
  assert.doesNotMatch(html, /contenteditable/i)
  assert.doesNotMatch(html, /<input[^>]*type="color"/i)
  assert.doesNotMatch(html, /<input[^>]*type="file"/i)
  assert.doesNotMatch(script, /api\.modula\.digital/, 'the API base lives in common.js, not the composer')
  const fetches = [...script.matchAll(/fetch\(([^)]*)\)/g)].map(match => match[1])
  assert.deepEqual(fetches, ["'/health.json', {cache: 'no-store'}"])
})

test('drafts list renders from the list endpoint', async () => {
  const other = {...EDITION, editionId: 'newsroom-test-2', headline: 'Second edition', status: 'scheduled'}
  const page = loadPage(async path => {
    if (path === '/v1/admin/newsroom/editions') return [EDITION, other]
    throw new Error(`unexpected call ${path}`)
  })
  await page.flush()
  assert.equal(page.get('signin-card').hidden, true)
  assert.equal(page.get('drafts-card').hidden, false)
  const list = page.get('editions-list')
  assert.equal(list.children.length, 2)
  assert.match(list.children[0].textContent, /Modula ships the morning paper/)
  assert.match(list.children[0].textContent, /announcement · draft · everyone/)
  assert.match(list.children[1].textContent, /Second edition/)
  assert.deepEqual(page.calls.map(call => call.path), ['/v1/admin/newsroom/editions'])
})

test('editor builds the compose payload from the design blocks', async () => {
  let saved = null
  const page = loadPage(async (path, options) => {
    if (path === '/v1/admin/newsroom/editions' && !options?.method) return []
    if (path === '/v1/admin/newsroom/editions' && options?.method === 'POST') {
      saved = options.body
      return {...EDITION, ...saved, blocks: saved.blocks, editionId: 'newsroom-new-1'}
    }
    throw new Error(`unexpected call ${path}`)
  })
  await page.flush()
  page.get('headline').value = 'Modula ships the morning paper'
  page.get('subject').value = 'The morning paper'
  page.get('standfirst').value = 'Your news, in the Modula design.'
  const storyInput = page.get('story-list').children[0].querySelector('textarea')
  storyInput.value = 'First paragraph of the story.'
  await page.get('add-summary-btn').fire('click')
  page.get('summary-list').children[0].querySelector('input').value = '5 people liked your posts'
  page.get('button-label').value = 'Open Modula'
  page.get('button-url').value = 'https://modula.digital/'
  await page.get('edition-form').fire('submit', {preventDefault: () => {}})
  // The submit handler is fire-and-forget (as in send.js): flush so the
  // save's promise chain finishes before asserting on its effects.
  await page.flush()
  assert.ok(saved, 'expected the draft to be saved')
  assert.equal(saved.kind, 'announcement')
  assert.equal(saved.audience, 'everyone')
  assert.equal(saved.headline, 'Modula ships the morning paper')
  assert.equal(saved.subject, 'The morning paper')
  assert.equal(saved.standfirst, 'Your news, in the Modula design.')
  // The payload was built inside the vm context, so its objects carry that
  // realm's prototype: compare through JSON, not by reference.
  assert.deepEqual(JSON.parse(JSON.stringify(saved.blocks)), [
    {type: 'headline', text: 'Modula ships the morning paper'},
    {type: 'standfirst', text: 'Your news, in the Modula design.'},
    {type: 'story', text: 'First paragraph of the story.'},
    {type: 'summary', rows: ['5 people liked your posts']},
    {type: 'button', label: 'Open Modula', url: 'https://modula.digital/'},
  ])
  assert.ok(!saved.blocks.some(block => block.type === 'section'), 'sections are paper-only, never composed')
  assert.equal(page.get('preview-card').hidden, false)
  assert.equal(page.get('actions-card').hidden, false)
})

test('preview renders light + dark from the real render path', async () => {
  const page = loadPage(async path => {
    if (path === '/v1/admin/newsroom/editions') return [EDITION]
    if (path === '/v1/admin/newsroom/editions/newsroom-test-1') return EDITION
    if (path === '/v1/admin/newsroom/editions/newsroom-test-1/preview') return realPreview(EDITION)
    throw new Error(`unexpected call ${path}`)
  })
  await page.flush()
  await page.get('editions-list').children[0].fire('click')
  await page.flush()
  await page.get('preview-btn').fire('click')
  await page.flush()
  const expected = realPreview(EDITION)
  assert.equal(page.get('preview-light').srcdoc, expected.htmlBody)
  assert.equal(page.get('preview-dark').srcdoc, expected.htmlBodyDark)
  assert.equal(page.get('preview-text').textContent, expected.textBody)
  assert.match(page.get('preview-light').srcdoc, /modula-wordmark-bw\.png/)
  assert.match(page.get('preview-dark').srcdoc, /Forced-dark preview/)
  assert.match(page.get('preview-text').textContent, /• 5 people liked your posts/)
})

test('send stays disabled until a test-send succeeds', async () => {
  const calls = []
  const page = loadPage(async (path, options) => {
    calls.push(path)
    if (path === '/v1/admin/newsroom/editions') return [EDITION]
    if (path === '/v1/admin/newsroom/editions/newsroom-test-1') return EDITION
    if (path === '/v1/admin/newsroom/editions/newsroom-test-1/test-send') {
      return {editionId: EDITION.editionId, mailJobId: 'mail-test-1', to: 'msjoy.andre@gmail.com', testSentAt: '2026-12-01T10:05:00.000Z'}
    }
    throw new Error(`unexpected call ${path}`)
  })
  await page.flush()
  await page.get('editions-list').children[0].fire('click')
  await page.flush()
  assert.equal(page.get('send-btn').disabled, true, 'send is disabled before any test-send')
  assert.equal(page.get('schedule-btn').disabled, true, 'schedule is disabled before any test-send')
  assert.ok(!calls.some(call => call.endsWith('/send')), 'no real send was attempted before the test-send')
  await page.get('test-send-btn').fire('click')
  await page.flush()
  assert.equal(page.get('send-btn').disabled, false, 'send unlocks after the test-send')
  assert.equal(page.get('schedule-btn').disabled, false, 'schedule unlocks after the test-send')
  assert.match(page.get('actions-status').textContent, /msjoy\.andre@gmail\.com/)
  assert.ok(!calls.some(call => call.endsWith('/send')), 'the test-send never executed a real send')
})

test('a non-admin sees the admin-only card', async () => {
  const page = loadPage(async () => {
    const error = new Error('Admin access required')
    error.status = 403
    throw error
  })
  await page.flush()
  assert.equal(page.get('admin-only-card').hidden, false)
  assert.equal(page.get('compose-card').hidden, true)
  assert.equal(page.get('drafts-card').hidden, true)
})

test('paper kinds fix the audience to digest readers', async () => {
  const page = loadPage(async path => {
    if (path === '/v1/admin/newsroom/editions') return []
    throw new Error(`unexpected call ${path}`)
  })
  await page.flush()
  page.get('kind').value = 'morning-paper'
  await page.get('kind').fire('change')
  assert.equal(page.get('audience').value, 'digest-readers')
  assert.equal(page.get('audience').disabled, true)
  page.get('kind').value = 'announcement'
  await page.get('kind').fire('change')
  assert.equal(page.get('audience').disabled, false)
})
