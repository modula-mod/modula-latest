import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {ingestProductManifest} from '../ingest.js'
import {validateMpsFrontendArtifact} from '../frontend.js'

const here = dirname(fileURLToPath(import.meta.url))

// Governed function.invoke contract v1, exercised against the neutral
// reference module (productId digital.modula.reference-notes, fields
// title/body, routes / and /note/:noteId). Every rejection below is a
// shape a host must never guess its way through.
function validateWithAction(action: Record<string, unknown>, mutate?: (artifact: Record<string, any>) => void) {
  const product = ingestProductManifest({
    filename: 'modula.product.json',
    bytes: readFileSync(join(here, '../../../..', 'fixtures/mps/reference-module/modula.product.json'), 'utf8'),
  }).product!
  const artifact = JSON.parse(
    readFileSync(join(here, '../../../..', 'fixtures/mps/reference-module/frontend/frontend.manifest.json'), 'utf8'),
  ) as Record<string, unknown>
  ;(artifact.actions as Record<string, unknown>[]).push(action)
  mutate?.(artifact as Record<string, any>)
  const bytes = Buffer.from(`${JSON.stringify(artifact)}\n`)
  return validateMpsFrontendArtifact({
    bytes,
    metadata: {...product.frontendArtifact!, sha256: createHash('sha256').update(bytes).digest('hex')},
    productId: product.productId,
    version: product.version,
    mode: 'declarative',
  })
}

function validContract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contractVersion: '1',
    functionId: 'digital.modula.reference-notes.function.note.create-daily',
    functionVersion: '1.0.0',
    inputBindings: [
      {target: 'date', source: {kind: 'localDate'}},
      {target: 'idempotencyKey', source: {kind: 'idempotencyKey'}},
    ],
    onSuccess: {kind: 'refresh', message: 'Daily note ready'},
    ...overrides,
  }
}

function action(functionInvoke: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {id: 'openDailyNote', family: 'function.invoke', label: "Today's note", functionInvoke, ...extra}
}

function expectRejected(candidate: Record<string, unknown>, why: string) {
  const result = validateWithAction(candidate)
  assert.equal(result.ok, false, why)
  assert.equal(
    result.diagnostics.some(item => item.code === 'MPS-FRONTEND-FUNCTION-001'),
    true,
    `${why}: ${result.diagnostics.map(item => `${item.code} ${item.message}`).join('; ')}`,
  )
}

test('function.invoke v1 accepts the daily-note shape and every bounded source', () => {
  const daily = validateWithAction(action(validContract()))
  assert.equal(daily.ok, true, daily.diagnostics.map(item => `${item.code} ${item.message}`).join('; '))

  const full = validateWithAction(action(validContract({
    functionId: 'echo',
    functionVersion: '2.1.0-rc.6',
    inputBindings: [
      {target: 'title', source: {kind: 'formField', fieldId: 'title'}},
      {target: 'document', source: {kind: 'formField', fieldId: 'body'}, required: false},
      {target: 'recordId', source: {kind: 'recordId'}, required: false},
      {target: 'noteId', source: {kind: 'routeParam', name: 'noteId'}, required: false},
      {target: 'mode', source: {kind: 'literal', value: 'daily'}},
      {target: 'limit', source: {kind: 'literal', value: 25}},
      {target: 'pinned', source: {kind: 'literal', value: false}},
      {target: 'folderId', source: {kind: 'literal', value: null}},
      {target: 'idempotencyKey', source: {kind: 'idempotencyKey'}},
      {target: 'date', source: {kind: 'localDate'}},
    ],
    onSuccess: {
      kind: 'route.open',
      route: '/note/:noteId',
      routeParams: [{name: 'noteId', source: {kind: 'outputField', field: 'id'}}],
    },
  }), {confirm: true, icon: 'system.plus'}))
  assert.equal(full.ok, true, full.diagnostics.map(item => `${item.code} ${item.message}`).join('; '))

  for (const onSuccess of [{kind: 'stay'}, {kind: 'dismiss'}, {kind: 'route.open', route: '/', routeParams: []}]) {
    const result = validateWithAction(action(validContract({inputBindings: [], onSuccess})))
    assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
  }
})

test('function.invoke v1 rejects every legacy and unversioned shape', () => {
  expectRejected({id: 'x', family: 'function.invoke', label: 'X', functionId: 'digital.modula.reference-notes.share'}, 'legacy flat functionId')
  expectRejected({id: 'x', family: 'function.invoke', label: 'X'}, 'bare legacy action')
  expectRejected(action(validContract(), {functionId: 'echo'}), 'flat field beside the contract')
  expectRejected(action(validContract(), {input: {defaults: {title: 'x'}}}), 'legacy input shaping')
  expectRejected(action(validContract(), {route: '/'}), 'legacy route')
  expectRejected(action(validContract({contractVersion: '2'})), 'unknown contract version')
  expectRejected(action(validContract({contractVersion: 1})), 'numeric contract version')
  const missing = validContract()
  delete missing.functionVersion
  expectRejected(action(missing), 'missing function version')
  expectRejected(action(validContract({extra: true})), 'unknown contract key')
  for (const functionVersion of ['^1.0.0', 'latest', '*', '1.0', '>=1.0.0', '01.0.0']) {
    expectRejected(action(validContract({functionVersion})), `version ${functionVersion}`)
  }
})

test('function.invoke v1 rejects foreign, malformed and unbounded function ids', () => {
  for (const functionId of [
    'digital.modula.vault-notes.function.note.create-daily',
    'digital.modula.reference-notes.function.',
    'digital.modula.reference-notes.functions.note-create',
    'Echo',
    'note.create',
    'echo/../admin',
    'e'.repeat(201),
    '',
  ]) {
    expectRejected(action(validContract({functionId})), `functionId ${functionId}`)
  }
})

test('function.invoke v1 rejects unbounded input bindings', () => {
  const bindings = (inputBindings: unknown) => action(validContract({inputBindings}))
  expectRejected(bindings('title'), 'bindings not an array')
  expectRejected(bindings(Array.from({length: 25}, (_, i) => ({target: `f${i}`, source: {kind: 'localDate'}}))), 'too many bindings')
  expectRejected(bindings([{target: 'a.b', source: {kind: 'localDate'}}]), 'dotted target')
  expectRejected(bindings([{target: '__proto__', source: {kind: 'localDate'}}]), 'proto target')
  expectRejected(bindings([{target: 'constructor', source: {kind: 'localDate'}}]), 'constructor target')
  expectRejected(bindings([
    {target: 'date', source: {kind: 'localDate'}},
    {target: 'date', source: {kind: 'idempotencyKey'}},
  ]), 'duplicate target')
  expectRejected(bindings([{target: 'x', source: {kind: 'formField', fieldId: 'password'}}]), 'undeclared field')
  expectRejected(bindings([{target: 'x', source: {kind: 'routeParam', name: 'accountId'}}]), 'undeclared route param')
  expectRejected(bindings([{target: 'x', source: {kind: 'expression', value: 'record.title'}}]), 'expression source')
  expectRejected(bindings([{target: 'x', source: {kind: 'recordField', field: 'title'}}]), 'record field source')
  expectRejected(bindings([{target: 'x', source: {kind: 'settings', key: 'token'}}]), 'settings source')
  expectRejected(bindings([{target: 'x', source: {kind: 'outputField', field: 'id'}}]), 'output as input')
  expectRejected(bindings([{target: 'x', source: {kind: 'literal', value: {blocks: []}}}]), 'object literal')
  expectRejected(bindings([{target: 'x', source: {kind: 'literal', value: ['a']}}]), 'array literal')
  expectRejected(bindings([{target: 'x', source: {kind: 'literal', value: 'a'.repeat(501)}}]), 'long literal')
  expectRejected(bindings([{target: 'x', source: {kind: 'recordId', recordType: 'note'}}]), 'extra source key')
  expectRejected(bindings([{target: 'x', source: {kind: 'localDate'}, required: false}]), 'optional always-present source')
  expectRejected(bindings([{target: 'x', source: {kind: 'localDate'}, transform: 'text.slug@1'}]), 'extra binding key')
  expectRejected(bindings([{source: {kind: 'localDate'}}]), 'missing target')
})

test('function.invoke v1 rejects unbounded success mappings', () => {
  const success = (onSuccess: unknown) => action(validContract({onSuccess}))
  expectRejected(success({kind: 'url.open', url: 'https://example.com'}), 'arbitrary URL')
  expectRejected(success({kind: 'action.invoke', actionId: 'deleteNote'}), 'chained action')
  expectRejected(success({kind: 'refresh', route: '/'}), 'route on refresh')
  expectRejected(success({kind: 'refresh', message: 'a'.repeat(121)}), 'long message')
  expectRejected(success({kind: 'refresh', message: 'done\u0007'}), 'control character message')
  expectRejected(success({kind: 'route.open', route: '/admin', routeParams: []}), 'undeclared route')
  expectRejected(success({kind: 'route.open', route: 'https://example.com', routeParams: []}), 'external route')
  expectRejected(success({kind: 'route.open', route: '/note/:noteId', routeParams: []}), 'missing route param')
  expectRejected(success({kind: 'route.open', route: '/', routeParams: [{name: 'noteId', source: {kind: 'recordId'}}]}), 'extra route param')
  expectRejected(success({
    kind: 'route.open', route: '/note/:noteId',
    routeParams: [{name: 'noteId', source: {kind: 'outputField', field: 'note.id'}}],
  }), 'output path')
  expectRejected(success({
    kind: 'route.open', route: '/note/:noteId',
    routeParams: [{name: 'noteId', source: {kind: 'literal', value: 'fixed'}}],
  }), 'literal route param')
  expectRejected(success({
    kind: 'route.open', route: '/note/:noteId',
    routeParams: [{name: 'other', source: {kind: 'recordId'}}],
  }), 'wrong route param name')
  expectRejected(success('refresh'), 'string onSuccess')
})

test('function.invoke v1 accepts a field declared only in a view state', () => {
  const result = validateWithAction(
    action(validContract({inputBindings: [{target: 'note', source: {kind: 'formField', fieldId: 'stateNote'}}]})),
    artifact => {
      artifact.views[0].states.empty.children.push({
        type: 'field',
        field: {id: 'stateNote', label: 'Note', type: 'text'},
      })
    },
  )
  assert.equal(result.ok, true, result.diagnostics.map(item => `${item.code} ${item.message}`).join('; '))
})
