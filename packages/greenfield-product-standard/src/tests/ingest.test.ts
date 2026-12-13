import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {ingestProductManifest} from '../ingest.js'
import {projectGreenfieldProduct} from '../mapping.js'
import {UTILITY_CONVERTER_CATEGORIES, validateMpsFrontendArtifact} from '../frontend.js'
import {toMpsEventType} from '../adapters.js'
import {greenfieldBackendModeFromMps, registryKindFromDeclared} from '../kinds.js'

const here = dirname(fileURLToPath(import.meta.url))

function fixture(name: string) {
  return readFileSync(join(here, '../../../..', 'fixtures/mps', name, 'modula.product.json'), 'utf8')
}

function validateFrontendMutation(mutator: (artifact: Record<string, unknown>) => void) {
  const product = ingestProductManifest({filename: 'modula.product.json', bytes: fixture('reference-module')}).product!
  const source = readFileSync(join(here, '../../../..', 'fixtures/mps/reference-module/frontend/frontend.manifest.json'), 'utf8')
  const artifact = JSON.parse(source) as Record<string, unknown>
  mutator(artifact)
  const bytes = Buffer.from(`${JSON.stringify(artifact)}\n`)
  return validateMpsFrontendArtifact({
    bytes,
    metadata: {...product.frontendArtifact!, sha256: createHash('sha256').update(bytes).digest('hex')},
    productId: product.productId,
    version: product.version,
    mode: 'declarative',
  })
}

test('kind aliases map developer names onto MPS registry kinds', () => {
  assert.equal(registryKindFromDeclared('backend-service'), 'service')
  assert.equal(registryKindFromDeclared('game-module'), 'game')
  assert.equal(greenfieldBackendModeFromMps('none'), 'frontend-only')
  assert.equal(greenfieldBackendModeFromMps('greenfield-records'), 'greenfield-managed')
})

test('event adapter produces MPS product event identifiers', () => {
  assert.equal(
    toMpsEventType('digital.modula.reference-notes', 'note.created'),
    'digital.modula.reference-notes.note.created.v1',
  )
})

test('reference module ingest is generic', () => {
  const result = ingestProductManifest({filename: 'modula.product.json', bytes: fixture('reference-module')})
  assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
  const projection = projectGreenfieldProduct(result.product!)
  assert.equal(projection.productId, 'digital.modula.reference-notes')
  assert.equal(projection.registryKind, 'module')
  assert.equal(projection.frontendMode, 'declarative')
  assert.equal(projection.frontendArtifact?.path, 'frontend/frontend.manifest.json')
  assert.match(projection.frontendArtifact?.sha256 ?? '', /^[a-f0-9]{64}$/)
  assert.equal(projection.backendMode, 'greenfield-records')
  assert.equal(projection.familyId, 'digital.modula.reference-vault')
  assert.equal(projection.protocol, 'greenfield.v1')
  assert.equal(projection.presentationAssets.length > 0, true)
})

test('frontend artifact is identity-bound, hash-bound, and rejects executable escape hatches', () => {
  const product = ingestProductManifest({filename: 'modula.product.json', bytes: fixture('reference-module')}).product!
  const bytes = readFileSync(join(here, '../../../..', 'fixtures/mps/reference-module/frontend/frontend.manifest.json'))
  const valid = validateMpsFrontendArtifact({
    bytes,
    metadata: product.frontendArtifact!,
    productId: product.productId,
    version: product.version,
    mode: 'declarative',
  })
  assert.equal(valid.ok, true, valid.diagnostics.map(item => item.message).join('; '))
  const tampered = validateMpsFrontendArtifact({
    bytes: Buffer.concat([bytes, Buffer.from(' ')]),
    metadata: product.frontendArtifact!,
    productId: product.productId,
    version: product.version,
    mode: 'declarative',
  })
  assert.equal(tampered.diagnostics.some(item => item.code === 'MPS-FRONTEND-013'), true)
  const executable = JSON.parse(bytes.toString('utf8'))
  executable.views[0].root.rawJs = 'alert(1)'
  const executableBytes = Buffer.from(`${JSON.stringify(executable)}\n`)
  const unsafe = validateMpsFrontendArtifact({
    bytes: executableBytes,
    metadata: {...product.frontendArtifact!, sha256: createHash('sha256').update(executableBytes).digest('hex')},
    productId: product.productId,
    version: product.version,
    mode: 'declarative',
  })
  assert.equal(unsafe.diagnostics.some(item => item.code === 'MPS-FRONTEND-SECURITY-001'), true)
})

test('frontend mirror accepts bounded query, lifecycle, defaults, and rich-text transforms', () => {
  const result = validateFrontendMutation(artifact => {
    const views = artifact.views as Record<string, unknown>[]
    const homeBindings = views[0]!.bindings as Array<Record<string, unknown>>
    homeBindings[0]!.query = {filters: {archived: false}, limit: 25, recordState: 'deleted'}
    const actions = artifact.actions as Array<Record<string, unknown>>
    actions.push(
      {id: 'restoreNote', family: 'record.restore', label: 'Restore', recordType: 'note'},
      {id: 'purgeNote', family: 'record.purge', label: 'Delete permanently', recordType: 'note', confirm: true},
    )
    const create = actions.find(action => action.id === 'createNote')!
    create.input = {
      defaults: {archived: false, tags: []},
      transforms: [{target: 'plainTextProjection', source: 'body', transform: 'richText.plainText@1'}],
    }
  })
  assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
})

test('frontend mirror accepts vault-compat bindings, media/toggle actions, and slug transforms (MPS PR #11)', () => {
  const result = validateFrontendMutation(artifact => {
    const views = artifact.views as Record<string, unknown>[]
    const homeBindings = views[0]!.bindings as Array<Record<string, unknown>>
    homeBindings.push(
      {id: 'noteMedia', source: 'record.media', recordType: 'note'},
      {id: 'noteRevision', source: 'record.revision', recordType: 'note'},
      {id: 'noteRevisions', source: 'record.revisions', recordType: 'note'},
    )
    const actions = artifact.actions as Array<Record<string, unknown>>
    actions.push(
      {id: 'attachNoteMedia', family: 'media.attach', label: 'Attach media', recordType: 'note'},
      {id: 'togglePin', family: 'record.toggle', label: 'Pin', recordType: 'note'},
      {id: 'openNoteMedia', family: 'media.open', label: 'Open media', recordType: 'note'},
      {id: 'detachNoteMedia', family: 'media.detach', label: 'Detach media', recordType: 'note'},
    )
    const create = actions.find(action => action.id === 'createNote')!
    create.input = {
      transforms: [{target: 'normalizedName', source: 'body', transform: 'text.slug@1'}],
    }
  })
  assert.equal(result.ok, true, result.diagnostics.map(item => `${item.code} ${item.message}`).join('; '))
  assert.equal(result.diagnostics.length, 0)
})

test('frontend mirror rejects unsafe lifecycle and input shaping', () => {
  const purge = validateFrontendMutation(artifact => {
    const actions = artifact.actions as Array<Record<string, unknown>>
    actions.push({id: 'purgeNote', family: 'record.purge', label: 'Delete permanently', recordType: 'note'})
  })
  assert.equal(purge.diagnostics.some(item => item.code === 'MPS-FRONTEND-136'), true)

  const transform = validateFrontendMutation(artifact => {
    const actions = artifact.actions as Array<Record<string, unknown>>
    actions.find(action => action.id === 'createNote')!.input = {
      transforms: [{target: 'plainTextProjection', source: 'body', transform: 'javascript.eval'}],
    }
  })
  assert.equal(transform.diagnostics.some(item => item.code === 'MPS-FRONTEND-139'), true)

  const filter = validateFrontendMutation(artifact => {
    const views = artifact.views as Record<string, unknown>[]
    const homeBindings = views[0]!.bindings as Array<Record<string, unknown>>
    homeBindings[0]!.query = {filters: {archived: {not: true}}}
  })
  assert.equal(filter.diagnostics.some(item => item.code === 'MPS-FRONTEND-138'), true)
})

test('frontend mirror validates neutral semantic Product UI and capability declarations', () => {
  const accepted = validateFrontendMutation(artifact => {
    artifact.capabilities = {
      required: ['ui.richText@1'],
      optional: [{id: 'ui.graph', version: '1', fallback: {id: 'ui.record-table', version: '1'}}],
    }
    const views = artifact.views as Record<string, unknown>[]
    const root = views[0]!.root as Record<string, unknown>
    const children = root.children as unknown[]
    children.push({
      id: 'alpha.graph',
      type: 'Graph',
      version: '1.0.0',
      capability: {id: 'ui.graph', version: '1'},
      nodeBinding: 'alpha.nodes',
      edgeBinding: 'alpha.edges',
      layout: 'hierarchical',
    })
  })
  assert.equal(accepted.ok, true, accepted.diagnostics.map(item => item.message).join('; '))

  const requiredFallback = validateFrontendMutation(artifact => {
    artifact.capabilities = {required: [{id: 'ui.graph', version: '1', fallback: {id: 'ui.record-table', version: '1'}}]}
  })
  assert.equal(requiredFallback.diagnostics.some(item => item.code === 'MPS-FRONTEND-110'), true)

  const undeclared = validateFrontendMutation(artifact => {
    const views = artifact.views as Record<string, unknown>[]
    const root = views[0]!.root as Record<string, unknown>
    const children = root.children as unknown[]
    children.push({
      id: 'beta.graph', type: 'Graph', version: '1.0.0', capability: {id: 'ui.graph', version: '1'},
      nodeBinding: 'beta.nodes', edgeBinding: 'beta.edges',
    })
  })
  assert.equal(undeclared.diagnostics.some(item => item.code === 'MPS-FRONTEND-SEMANTIC-002'), true)
})

test('backend-free plugin does not bind fake infrastructure', () => {
  const result = ingestProductManifest({filename: 'modula.product.json', bytes: fixture('reference-plugin')})
  assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
  const projection = projectGreenfieldProduct(result.product!)
  assert.equal(projection.backendMode, 'none')
  assert.equal(projection.greenfieldBackendMode, 'frontend-only')
  assert.equal(projection.storageMode, null)
  assert.equal(projection.bindsFakeBackend, false)
})

test('legacy module.manifest.json normalizes into MPS then the same projection', () => {
  const legacy = {
    moduleId: 'example.acme.notes',
    name: 'Acme Notes',
    version: '1.2.0',
    publisher: {publisherId: 'acme', displayName: 'Acme'},
    source: {repository: 'acme/notes', commit: 'a'.repeat(40), manifestPath: 'module.manifest.json'},
    backend: {mode: 'frontend-only'},
    extensionProduct: {kind: 'plugin'},
  }
  const result = ingestProductManifest({
    filename: 'module.manifest.json',
    bytes: JSON.stringify(legacy),
  })
  assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
  assert.equal(result.product?.format, 'module.manifest.json@greenfield-v1')
  assert.equal(result.product?.kind, 'plugin')
  assert.equal(result.product?.backendMode, 'none')
})

test('secret values and arbitrary protocol ranges are rejected', () => {
  const secrets = ingestProductManifest({
    filename: 'modula.product.json',
    bytes: JSON.stringify({identity: {id: 'example.acme.x', kind: 'plugin', version: '1.0.0'}, apiKey: 'sk-live'}),
  })
  assert.equal(secrets.ok, false)
  const protocol = ingestProductManifest({
    filename: 'modula.product.json',
    bytes: JSON.stringify({
      identity: {id: 'example.acme.x', kind: 'plugin', version: '1.0.0', displayName: 'X'},
      publisher: {id: 'acme'},
      source: {repository: 'acme/x', commit: 'a'.repeat(40)},
      frontend: {mode: 'none'},
      backend: {mode: 'none'},
      compatibility: {greenfieldProtocol: '^1.0.0'},
    }),
  })
  assert.equal(protocol.ok, false)
  assert.equal(protocol.diagnostics.some(item => item.code === 'MPS-COMPAT-001'), true)
})

test('reference service, connector, engine, and game ingest without vendor special cases', () => {
  for (const name of ['reference-service', 'reference-connector', 'reference-engine', 'reference-game'] as const) {
    const result = ingestProductManifest({filename: 'modula.product.json', bytes: fixture(name)})
    assert.equal(result.ok, true, `${name}: ${result.diagnostics.map(item => item.message).join('; ')}`)
    const projection = projectGreenfieldProduct(result.product!)
    assert.equal(projection.bindsFakeBackend, false)
    assert.equal(projection.protocol, 'greenfield.v1')
  }
})

test('second notes provider is a distinct product, not a name branch', () => {
  const notes = projectGreenfieldProduct(ingestProductManifest({filename: 'modula.product.json', bytes: fixture('reference-module')}).product!)
  const alt = projectGreenfieldProduct(ingestProductManifest({filename: 'modula.product.json', bytes: fixture('reference-notes-alt')}).product!)
  assert.notEqual(notes.productId, alt.productId)
  assert.equal(notes.capabilities.providerRoles.includes('notes.provider'), true)
  assert.equal(alt.capabilities.providerRoles.includes('notes.provider'), true)
})

test('unsupported frontend and backend modes fail', () => {
  const frontend = ingestProductManifest({
    filename: 'modula.product.json',
    bytes: JSON.stringify({
      identity: {id: 'example.acme.x', kind: 'plugin', version: '1.0.0', displayName: 'X'},
      publisher: {id: 'acme'},
      source: {repository: 'acme/x', commit: 'a'.repeat(40)},
      frontend: {mode: 'remote-javascript'},
      backend: {mode: 'none'},
    }),
  })
  assert.equal(frontend.ok, false)
  assert.equal(frontend.diagnostics.some(item => item.code === 'MPS-FRONTEND-001'), true)
  const backend = ingestProductManifest({
    filename: 'modula.product.json',
    bytes: JSON.stringify({
      identity: {id: 'example.acme.x', kind: 'plugin', version: '1.0.0', displayName: 'X'},
      publisher: {id: 'acme'},
      source: {repository: 'acme/x', commit: 'a'.repeat(40)},
      frontend: {mode: 'none'},
      backend: {mode: 'arbitrary-http'},
    }),
  })
  assert.equal(backend.ok, false)
  assert.equal(backend.diagnostics.some(item => item.code === 'MPS-BACKEND-001'), true)
})

function productWithMonetisation(monetisation: unknown) {
  return JSON.stringify({
    identity: {id: 'example.acme.x', kind: 'game', version: '1.0.0', displayName: 'X'},
    publisher: {id: 'acme'},
    source: {repository: 'acme/x', commit: 'a'.repeat(40)},
    frontend: {mode: 'none'},
    backend: {mode: 'none'},
    ...(monetisation === undefined ? {} : {monetisation}),
  })
}

test('monetisation declaration rides the product manifest for non-module kinds (M1)', () => {
  const premium = {
    mode: 'ads+premium',
    ads: {slots: [{id: 'banner-home', format: 'banner'}], provider: 'modula-house'},
    premium: {priceMinor: 499, currency: 'USD', model: 'subscription', trialDays: 7, entitlement: 'product:acme/example.acme.x', removesAds: true},
  }
  const result = ingestProductManifest({filename: 'modula.product.json', bytes: productWithMonetisation(premium)})
  assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
  assert.equal(result.product?.kind, 'game')
  assert.equal(result.product?.monetisation?.mode, 'ads+premium')
  assert.equal(result.product?.monetisation?.premium?.priceMinor, 499)
  const projection = projectGreenfieldProduct(result.product!)
  assert.equal(projection.monetisation?.mode, 'ads+premium')
  assert.equal(projection.monetisation?.ads?.slots[0]?.format, 'banner')

  const absent = ingestProductManifest({filename: 'modula.product.json', bytes: productWithMonetisation(undefined)})
  assert.equal(absent.ok, true, absent.diagnostics.map(item => item.message).join('; '))
  assert.equal(absent.product?.monetisation, null)
  assert.equal(projectGreenfieldProduct(absent.product!).monetisation, null)
})

test('monetisation declaration failures fail ingest (M1)', () => {
  const cases: Array<{name: string; value: unknown; code: string}> = [
    {name: 'unknown mode', value: {mode: 'donations'}, code: 'MONETISATION_INVALID_MODE'},
    {name: 'zero price', value: {mode: 'premium', premium: {priceMinor: 0, currency: 'USD', model: 'one-time', entitlement: 'product:acme/example.acme.x'}}, code: 'MONETISATION_PREMIUM_PRICE_NOT_POSITIVE'},
    {name: 'negative price', value: {mode: 'premium', premium: {priceMinor: -5, currency: 'USD', model: 'one-time', entitlement: 'product:acme/example.acme.x'}}, code: 'MONETISATION_PREMIUM_PRICE_NOT_POSITIVE'},
    {name: 'price above the single-payment cap', value: {mode: 'premium', premium: {priceMinor: 100001, currency: 'USD', model: 'one-time', entitlement: 'product:acme/example.acme.x'}}, code: 'MONETISATION_PREMIUM_PRICE_ABOVE_MAXIMUM'},
    {name: 'undeclared ad format', value: {mode: 'ads', ads: {slots: [{id: 'pop', format: 'popup'}]}}, code: 'MONETISATION_ADS_INVALID_FORMAT'},
    {name: 'non-house provider', value: {mode: 'ads', ads: {slots: [{id: 'banner-home', format: 'banner'}], provider: 'third-party'}}, code: 'MONETISATION_ADS_INVALID_PROVIDER'},
  ]
  for (const {name, value, code} of cases) {
    const result = ingestProductManifest({filename: 'modula.product.json', bytes: productWithMonetisation(value)})
    assert.equal(result.ok, false, `${name}: expected ingest to fail`)
    assert.equal(result.diagnostics.some(item => item.code === 'MPS-MONETISATION-001'), true, `${name}: expected an MPS-MONETISATION-001 diagnostic`)
    assert.equal(
      result.diagnostics.some(item => item.message.includes(code)),
      true,
      `${name}: expected the diagnostic to name ${code}`,
    )
  }
})

test('legacy module.manifest.json keeps a monetisation declaration through the adapter (M1)', () => {
  const legacy = {
    moduleId: 'example.acme.notes',
    name: 'Acme Notes',
    version: '1.2.0',
    publisher: {publisherId: 'acme', displayName: 'Acme'},
    source: {repository: 'acme/notes', commit: 'a'.repeat(40), manifestPath: 'module.manifest.json'},
    backend: {mode: 'frontend-only'},
    extensionProduct: {kind: 'plugin'},
    monetisation: {mode: 'premium', premium: {priceMinor: 299, currency: 'USD', model: 'one-time', entitlement: 'product:acme/example.acme.notes'}},
  }
  const result = ingestProductManifest({filename: 'module.manifest.json', bytes: JSON.stringify(legacy)})
  assert.equal(result.ok, true, result.diagnostics.map(item => item.message).join('; '))
  assert.equal(result.product?.monetisation?.mode, 'premium')
  assert.equal(result.product?.monetisation?.premium?.priceMinor, 299)
})

test('utility panels are bounded shell-owned declarations', () => {
  const view = (artifact: Record<string, unknown>) => (artifact.views as Record<string, unknown>[])[0]!
  const add = (artifact: Record<string, unknown>, nodes: unknown[], capabilities: string[]) => {
    artifact.capabilities = {required: capabilities}
    const root = view(artifact).root as Record<string, unknown>
    ;(root.children as unknown[]).push(...nodes)
  }
  const timer = {id: 'timer', type: 'utilityTimer', text: 'Timer', presets: [60, 300]}
  const calc = {id: 'calc', type: 'utilityCalculator', text: 'Calculator', accessibility: {label: 'Calculator', role: 'group'}}
  const conv = {id: 'conv', type: 'utilityConverter', text: 'Convert', category: 'length'}
  const allCaps = ['ui.utilityTimer@1', 'ui.utilityCalculator@1', 'ui.utilityConverter@1']
  const ok = validateFrontendMutation(a => add(a, [timer, calc, conv], allCaps))
  assert.equal(ok.ok, true, ok.diagnostics.map(i => i.message).join('; '))
  // A utility in a view state is inspected and accepted on the same terms.
  const inState = validateFrontendMutation(a => {
    a.capabilities = {required: ['ui.utilityTimer@1']}
    view(a).states = {empty: timer}
  })
  assert.equal(inState.ok, true, inState.diagnostics.map(i => i.message).join('; '))
  assert.deepEqual([...UTILITY_CONVERTER_CATEGORIES], [
    'length', 'mass', 'temperature', 'volume', 'area', 'speed',
    'time', 'data', 'pressure', 'energy', 'power', 'angle',
  ])
  for (const category of UTILITY_CONVERTER_CATEGORIES) {
    const result = validateFrontendMutation(a => add(a, [{...conv, category}], ['ui.utilityConverter@1']))
    assert.equal(result.ok, true, category + ': ' + result.diagnostics.map(i => i.message).join('; '))
  }
  const rejected = (mutator: (artifact: Record<string, unknown>) => void) => {
    const bad = validateFrontendMutation(mutator)
    assert.equal(bad.diagnostics.some(i => i.code === 'MPS-FRONTEND-UTILITY-001'), true,
      bad.diagnostics.map(i => `${i.code} ${i.path}`).join('; ') || 'accepted')
  }
  for (const [nodes, caps] of [
    [[{id: 'timer', type: 'utilityTimer', presets: [999999]}], ['ui.utilityTimer@1']],
    [[{id: 'calc', type: 'utilityCalculator', formula: '1+1'}], ['ui.utilityCalculator@1']],
    [[{id: 'conv', type: 'utilityConverter', category: 'currency'}], ['ui.utilityConverter@1']],
    // Category is never coerced: ["volume"] stringifies to a listed name,
    // and native rejects a non-string category on device.
    [[{...conv, category: ['volume']}], ['ui.utilityConverter@1']],
    [[{...conv, category: {name: 'volume'}}], ['ui.utilityConverter@1']],
    [[{...conv, category: 1}], ['ui.utilityConverter@1']],
    // Ids, presets and accessibility labels are typed, not stringified.
    [[{...timer, id: ['timer']}], ['ui.utilityTimer@1']],
    [[{...timer, presets: ['60']}], ['ui.utilityTimer@1']],
    [[{...calc, accessibility: {label: ['Calculator']}}], ['ui.utilityCalculator@1']],
    [[{id: 'timer', type: 'utilityTimer'}], []],
    // Ids are state keys: duplicates and a 17th utility are rejected.
    [[timer, {...calc, id: 'timer'}], allCaps],
    [Array.from({length: 17}, (_, i) => ({id: `u${i}`, type: 'utilityTimer'})), ['ui.utilityTimer@1']],
    // One declaration must never render per record.
    [[{id: 'rows', type: 'recordList', children: [timer]}], ['ui.utilityTimer@1']],
    // Wrong-kind keys, and presets that are empty, fractional, duplicated or not an array.
    [[{...calc, presets: [60]}], ['ui.utilityCalculator@1']],
    [[{...timer, category: 'length'}], ['ui.utilityTimer@1']],
    [[{...timer, presets: []}], ['ui.utilityTimer@1']],
    [[{...timer, presets: [1.5]}], ['ui.utilityTimer@1']],
    [[{...timer, presets: [60, 60]}], ['ui.utilityTimer@1']],
    [[{...timer, presets: '60'}], ['ui.utilityTimer@1']],
    // text and accessibility are typed and bounded, never arbitrary content.
    [[{...timer, text: {en: 'Timer'}}], ['ui.utilityTimer@1']],
    [[{...timer, text: 'x'.repeat(121)}], ['ui.utilityTimer@1']],
    [[{...timer, accessibility: {label: 'Timer', tree: {deep: true}}}], ['ui.utilityTimer@1']],
    [[{...timer, accessibility: {label: 'x'.repeat(201)}}], ['ui.utilityTimer@1']],
    [[{...timer, accessibility: 'Timer'}], ['ui.utilityTimer@1']],
  ] as const) {
    rejected(a => add(a, [...nodes], [...caps]))
  }
  // Component type is never coerced either: an array type that stringifies
  // to a utility name is an unknown component, not a utility that slips
  // past the per-kind checks (a converter with no category at all), and an
  // array recordList type cannot smuggle a utility into a template.
  for (const node of [
    {id: 'conv', type: ['utilityConverter']},
    {id: 'calc', type: ['utilityCalculator']},
    {id: 'timer', type: ['utilityTimer']},
    {id: 'rows', type: ['recordList'], children: [timer]},
    {id: 'conv', type: 1},
  ]) {
    const bad = validateFrontendMutation(a => add(a, [node], allCaps))
    assert.equal(bad.ok, false)
    assert.equal(bad.diagnostics.some(i => i.code === 'MPS-FRONTEND-115'), true,
      bad.diagnostics.map(i => `${i.code} ${i.path}`).join('; ') || 'accepted')
  }
  // Capability references are typed too: a nested array declares nothing.
  const badCapability = validateFrontendMutation(a => {
    add(a, [conv], [])
    a.capabilities = {required: [['ui.utilityConverter@1']]}
  })
  assert.equal(badCapability.ok, false)
  assert.equal(badCapability.diagnostics.some(i => i.code === 'MPS-FRONTEND-110'), true,
    badCapability.diagnostics.map(i => `${i.code} ${i.path}`).join('; ') || 'accepted')
  // Duplicates are document-wide: a state or fallback cannot reuse a root id.
  rejected(a => { add(a, [timer], ['ui.utilityTimer@1']); view(a).states = {empty: timer} })
  rejected(a => add(a, [timer, {id: 'wrap', type: 'section', fallback: timer}], ['ui.utilityTimer@1']))
})
