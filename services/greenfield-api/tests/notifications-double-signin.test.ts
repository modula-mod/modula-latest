// Regression test: the notifications site sign-in form must not fire
// POST /v1/sessions twice when submitted twice while the first request
// is still in flight. Two live sessions were minted from two POSTs
// 13 ms and 56 ms apart on 2026-11-29, because the submit handler had
// no in-flight guard at all. The fix guards the handler with a
// `signingIn` flag and disables the submit button until the request
// settles. This test loads the real common.js + the real page script
// in a vm sandbox with a stub DOM, stubs ModulaCentre.api with a
// controllable deferred, and dispatches two submit events back to back.
import {readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createContext, runInContext, type Context} from 'node:vm'
import {describe, expect, it} from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..', '..', '..', 'services', 'notifications-web')

const pages = ['app.js', 'send.js', 'triggers.js'] as const

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return {promise, resolve, reject}
}

interface StubEvent {
  preventDefault: () => void
  target: StubElement
}

interface StubElement {
  id: string
  hidden: boolean
  disabled: boolean
  value: string
  checked: boolean
  textContent: string
  innerHTML: string
  className: string
  style: Record<string, string>
  dataset: Record<string, string>
  offsetTop: number
  classList: {
    add: () => void
    remove: () => void
    toggle: () => void
    contains: () => boolean
  }
  addEventListener: (type: string, fn: (event: StubEvent) => unknown) => void
  removeEventListener: () => void
  listeners: (type: string) => Array<(event: StubEvent) => Promise<void>>
  querySelector: (selector: string) => StubElement
  querySelectorAll: (selector: string) => StubElement[]
  appendChild: (child: StubElement) => void
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  scrollIntoView: () => void
  focus: () => void
  click: () => void
  remove: () => void
}

function makeElement(id: string): StubElement {
  const byType = new Map<string, Array<(event: StubEvent) => Promise<void>>>()
  const el: StubElement = {
    id,
    hidden: false,
    disabled: false,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    className: '',
    style: {},
    dataset: {},
    offsetTop: 0,
    classList: {
      add: () => undefined,
      remove: () => undefined,
      toggle: () => undefined,
      contains: () => false,
    },
    addEventListener: (type, fn) => {
      const list = byType.get(type) ?? []
      list.push(fn as (event: StubEvent) => Promise<void>)
      byType.set(type, list)
    },
    removeEventListener: () => undefined,
    listeners: (type) => byType.get(type) ?? [],
    querySelector: () => makeElement('qs:' + id),
    querySelectorAll: () => [],
    appendChild: () => undefined,
    setAttribute: () => undefined,
    getAttribute: () => null,
    removeAttribute: () => undefined,
    scrollIntoView: () => undefined,
    focus: () => undefined,
    click: () => undefined,
    remove: () => undefined,
  }
  return el
}

interface StubStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

function makeStorage(): StubStorage {
  const store = new Map<string, string>()
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value)
    },
    removeItem: (key) => {
      store.delete(key)
    },
  }
}

interface ModulaCentreClient {
  api: (path: string, options?: Record<string, unknown>) => Promise<Record<string, unknown>>
}

interface Harness {
  form: StubElement
  submitButton: StubElement
  apiCalls: Array<{path: string}>
  pendingSessions: Array<Deferred<Record<string, unknown>>>
}

function loadPage(page: string): Harness {
  const elements = new Map<string, StubElement>()
  const getElement = (id: string): StubElement => {
    const existing = elements.get(id)
    if (existing) return existing
    const el = makeElement(id)
    elements.set(id, el)
    return el
  }
  const submitButton = makeElement('signin-submit-button')
  const form = getElement('signin-form')
  form.querySelector = () => submitButton

  const apiCalls: Array<{path: string}> = []
  const pendingSessions: Array<Deferred<Record<string, unknown>>> = []

  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    sessionStorage: makeStorage(),
    localStorage: makeStorage(),
    navigator: {},
    document: {
      getElementById: getElement,
      querySelector: (selector: string) => getElement('qs:' + selector),
      querySelectorAll: () => [],
      createElement: (tag: string) => makeElement('created:' + tag),
      body: makeElement('body'),
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => '',
    }),
    alert: () => undefined,
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  sandbox.location = {search: '', href: 'https://notifications.modula.digital/'}
  sandbox.scrollTo = () => undefined

  const context: Context = createContext(sandbox)
  runInContext(readFileSync(join(webRoot, 'common.js'), 'utf8'), context, {filename: 'common.js'})

  const centre = runInContext('ModulaCentre', context) as ModulaCentreClient
  centre.api = async (path: string) => {
    apiCalls.push({path})
    if (path === '/v1/sessions') {
      const d = deferred<Record<string, unknown>>()
      pendingSessions.push(d)
      return d.promise
    }
    return {items: []}
  }

  runInContext(readFileSync(join(webRoot, page), 'utf8'), context, {filename: page})
  return {form, submitButton, apiCalls, pendingSessions}
}

const tick = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

function sessionsPosted(harness: Harness): number {
  return harness.apiCalls.filter((call) => call.path === '/v1/sessions').length
}

describe('notifications-web sign-in double-submit guard', () => {
  for (const page of pages) {
    describe(page, () => {
      it('posts /v1/sessions only once for two submits while the first is in flight', async () => {
        const harness = loadPage(page)
        const submit = harness.form.listeners('submit')
        expect(submit).toHaveLength(1)
        const event: StubEvent = {preventDefault: () => undefined, target: harness.form}

        const first = submit[0](event)
        const second = submit[0](event)
        // The second submit is dropped synchronously, before any await.
        expect(sessionsPosted(harness)).toBe(1)
        expect(harness.submitButton.disabled).toBe(true)
        await second

        // Release the first request successfully; the guard must clear.
        harness.pendingSessions[0].resolve({accessToken: 'access-1', refreshToken: 'refresh-1'})
        await first
        await tick()
        expect(harness.submitButton.disabled).toBe(false)

        // A fresh submit after the first settles posts again.
        const third = submit[0](event)
        await tick()
        expect(sessionsPosted(harness)).toBe(2)
        harness.pendingSessions[1].resolve({accessToken: 'access-2', refreshToken: 'refresh-2'})
        await third
      })

      it('releases the guard after a failed sign-in so the user can retry', async () => {
        const harness = loadPage(page)
        const submit = harness.form.listeners('submit')
        const event: StubEvent = {preventDefault: () => undefined, target: harness.form}

        const first = submit[0](event)
        expect(sessionsPosted(harness)).toBe(1)
        expect(harness.submitButton.disabled).toBe(true)

        const failure = new Error('Unauthorized') as Error & {status: number}
        failure.status = 401
        harness.pendingSessions[0].reject(failure)
        await first
        await tick()
        expect(harness.submitButton.disabled).toBe(false)

        submit[0](event)
        await tick()
        expect(sessionsPosted(harness)).toBe(2)
        harness.pendingSessions[1].resolve({accessToken: 'access-3', refreshToken: 'refresh-3'})
      })
    })
  }
})
