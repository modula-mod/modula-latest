import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import test from 'node:test'
import {readFileSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {ingestProductManifest} from '../ingest.js'
import {validateMpsFrontendArtifact} from '../frontend.js'

const here = dirname(fileURLToPath(import.meta.url))

// Governed Record Media v1, against the neutral reference module (views
// home/detail, bindings notes/note, route /note/:noteId). A package names
// a binding, a role and bounded presentation, never a URL or an asset.
function validate(mutate: (artifact: Record<string, any>) => void) {
  const product = ingestProductManifest({
    filename: 'modula.product.json',
    bytes: readFileSync(join(here, '../../../..', 'fixtures/mps/reference-module/modula.product.json'), 'utf8'),
  }).product!
  const artifact = JSON.parse(
    readFileSync(join(here, '../../../..', 'fixtures/mps/reference-module/frontend/frontend.manifest.json'), 'utf8'),
  ) as Record<string, any>
  mutate(artifact)
  const bytes = Buffer.from(`${JSON.stringify(artifact)}\n`)
  return validateMpsFrontendArtifact({
    bytes,
    metadata: {...product.frontendArtifact!, sha256: createHash('sha256').update(bytes).digest('hex')},
    productId: product.productId,
    version: product.version,
    mode: 'declarative',
  })
}

function poster(overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    type: 'image', capability: 'media.recordImage@1',
    recordMedia: {
      contractVersion: '1', binding: 'notes', role: 'poster', variant: 'preview',
      aspect: 'portrait', altField: 'title', ...overrides,
    },
    ...extra,
  }
}

function player(overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    type: 'media', capability: 'media.playback@1',
    recordMedia: {
      contractVersion: '1', binding: 'note', role: 'video', posterRole: 'poster',
      presentation: 'inline', autoplay: 'never', loop: false, miniPlayer: true,
      pictureInPicture: true, progress: 'account', titleField: 'title', ...overrides,
    },
    ...extra,
  }
}

/** The valid governed artifact every rejection below breaks one way. */
function governed(artifact: Record<string, any>) {
  artifact.capabilities.required.push('media.recordImage@1', 'media.playback@1')
  artifact.views[0].bindings[0].query = {
    limit: 50, mediaRoles: ['poster'], sort: 'episode', direction: 'asc',
    filters: {state: 'published', story: {routeParam: 'noteId'}},
  }
  artifact.views[0].root.children.push(poster())
  artifact.views[1].bindings[0].query = {mediaRoles: ['poster', 'video']}
  artifact.views[1].root.children.push(player())
  artifact.actions.push({
    id: 'attachVideo', family: 'media.attach', label: 'Add video', recordType: 'note',
    mediaAttach: {contractVersion: '1', role: 'video', accept: 'video', cardinality: 'one', source: 'photosOrFiles'},
  })
}

function expectOk(mutate: (artifact: Record<string, any>) => void, why: string) {
  const result = validate(mutate)
  assert.equal(result.ok, true, `${why}: ${result.diagnostics.map(item => `${item.code} ${item.path} ${item.message}`).join('; ')}`)
}

function expectRejected(mutate: (artifact: Record<string, any>) => void, why: string) {
  const result = validate(mutate)
  assert.equal(result.ok, false, why)
  assert.equal(
    result.diagnostics.some(item => item.code === 'MPS-FRONTEND-MEDIA-001'),
    true,
    `${why}: ${result.diagnostics.map(item => `${item.code} ${item.message}`).join('; ')}`,
  )
}

test('governed record media v1 accepts poster, player, attach and the query extension', () => {
  expectOk(governed, 'the contract example shape')
  expectOk(artifact => {
    governed(artifact)
    artifact.views[0].bindings[0].query = {continueWatching: true, mediaRoles: ['poster']}
  }, 'continue watching declaration')
  expectOk(artifact => {
    governed(artifact)
    artifact.capabilities.required = artifact.capabilities.required.filter((item: string) => item !== 'media.playback@1')
    artifact.capabilities.optional.push('media.playback@1')
    artifact.views[1].root.children.at(-1).fallback = {type: 'emptyState', text: 'Video is not available on this host'}
  }, 'optional playback with a real fallback')
  expectOk(artifact => {
    governed(artifact)
    artifact.resources = [{id: 'mark', path: 'resources/mark.png', mediaType: 'image/png', sha256: 'a'.repeat(64)}]
    artifact.views[0].root.children.push({type: 'image', resource: 'mark'})
  }, 'verified package resource stays legal')
})

test('existing non-governed artifacts are unchanged by this contract', () => {
  expectOk(() => {}, 'reference module as shipped')
  expectOk(artifact => {
    // Legacy URL images are not silently cut off: that needs an inventory
    // and an explicit compatibility decision, not this slice.
    artifact.views[0].root.children.push({type: 'image', url: 'https://example.com/cover.png'})
    artifact.views[0].root.children.push({type: 'media', valuePath: 'data.coverUrl'})
    artifact.views[0].bindings[0].query.filters = Object.fromEntries(
      Array.from({length: 12}, (_, i) => [`field${i}`, 'x']),
    )
    artifact.actions.push({id: 'attachNoteMedia', family: 'media.attach', label: 'Attach media', recordType: 'note'})
  }, 'legacy url, filters and attachment-only attach')
  // limit is a legacy field: the governed 1-100 bound never reaches a
  // non-governed query, on any binding.
  for (const limit of [200, 0, 1.5]) {
    expectOk(artifact => { artifact.views[0].bindings[0].query.limit = limit }, `legacy limit ${limit}`)
  }
  expectOk(artifact => {
    artifact.views[1].bindings[0].query = {limit: 200}
    artifact.views[3].bindings[0].query = {limit: 0}
  }, 'legacy limit on detail and settings bindings')
  expectOk(artifact => {
    artifact.views[0].root.children.push({type: 'image'}, {type: 'media'}, {type: 'image', valuePath: 'data.title'})
  }, 'plain legacy image and media nodes')
})

test('governed media rejects every other media source', () => {
  const break_ = (mutate: (artifact: Record<string, any>) => void) => (artifact: Record<string, any>) => {
    governed(artifact)
    mutate(artifact)
  }
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'image', url: 'https://example.com/x.png'}) }), 'url beside governed media')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'image', valuePath: 'data.coverUrl'}) }), 'URL-shaped valuePath')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'media', valuePath: 'thumbnailURL'}) }), 'URL leaf')
  expectRejected(break_(a => { a.views[0].root.children.at(-1).url = 'https://example.com/x.png' }), 'url on the governed node')
  expectRejected(break_(a => { a.views[0].root.children.at(-1).resource = 'mark' }), 'resource on the governed node')
  expectRejected(break_(a => { a.views[0].root.children.at(-1).children = [] }), 'children on the governed node')
  expectRejected(break_(a => { a.views[0].root.children.at(-1).fallback = {type: 'text', text: 'x'} }), 'fallback on a required capability')
  expectRejected(break_(a => {
    a.capabilities.required = a.capabilities.required.filter((item: string) => item !== 'media.playback@1')
    a.capabilities.optional.push('media.playback@1')
  }), 'optional without a fallback')
  expectRejected(break_(a => { a.views[0].root.children.at(-1).recordMedia.assetId = 'asset-1' }), 'package naming an asset')
  expectRejected(break_(a => { a.views[0].root.children.at(-1).recordMedia.width = 1080 }), 'package naming a size')
  expectRejected(a => {
    a.views[0].bindings[0].query.mediaRoles = ['poster']
    a.views[0].root.children.push(poster())
  }, 'capability never declared')
  expectRejected(break_(a => { a.views[0].root.children.at(-1).capability = 'media.playback@1' }), 'capability does not match the node')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'text', text: 'x', recordMedia: {}}) }), 'recordMedia on text')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'image', capability: 'media.recordImage@1'}) }), 'capability without the contract')
  // A plain node is not innocent: the legacy host fetches record URL
  // fields the node never names. Only recordMedia, or exactly a
  // verified package resource image, survives in a governed artifact.
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'image'}) }), 'plain image beside governed media')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'media'}) }), 'plain media beside governed media')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'image', valuePath: 'data.title'}) }), 'innocuous valuePath')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'media', valuePath: 'data.title'}) }), 'innocuous media valuePath')
  expectRejected(break_(a => { a.views[0].root.children.push({type: 'image', text: 'cover'}) }), 'image with only a label')
  const withMark = (node: Record<string, unknown>) => break_(a => {
    a.resources = [{id: 'mark', path: 'resources/mark.png', mediaType: 'image/png', sha256: 'a'.repeat(64)}]
    a.views[0].root.children.push(node)
  })
  expectRejected(withMark({type: 'media', resource: 'mark'}), 'resource media is not a player')
  expectRejected(withMark({type: 'image', resource: 'mark', url: 'https://example.com/x.png'}), 'resource plus url')
  expectRejected(withMark({type: 'image', resource: 'mark', valuePath: 'data.title'}), 'resource plus valuePath')
  expectRejected(withMark({type: 'image', resource: 'missing'}), 'unverified resource')
  expectRejected(withMark({type: 'image', resource: 7}), 'non-string resource')
})

test('one declared player never becomes a feed of players', () => {
  for (const template of ['recordList', 'recordRow']) {
    expectRejected(a => {
      governed(a)
      a.views[1].root.children.pop() // the one legal player, so only the template is at fault
      a.views[1].root.children.push({type: template, binding: 'note', children: [player()]})
    }, `player inside a ${template} template`)
    expectRejected(a => {
      governed(a)
      a.views[1].root.children.pop()
      a.views[1].root.children.push({type: template, binding: 'note', children: [{type: 'stack', children: [player()]}]})
    }, `player nested inside a ${template} template`)
  }
  // Poster images in rows are the intended case and stay legal.
  expectOk(a => {
    governed(a)
    a.views[0].root.children.pop()
    a.views[0].root.children.push({type: 'recordList', binding: 'notes', children: [poster()]})
  }, 'poster inside a recordList template')
})

test('governed media rejects unbounded nodes, bindings and roles', () => {
  const node = (mutate: (contract: Record<string, any>, artifact: Record<string, any>) => void) => (artifact: Record<string, any>) => {
    governed(artifact)
    mutate(artifact.views[0].root.children.at(-1).recordMedia, artifact)
  }
  const play = (mutate: (contract: Record<string, any>, artifact: Record<string, any>) => void) => (artifact: Record<string, any>) => {
    governed(artifact)
    mutate(artifact.views[1].root.children.at(-1).recordMedia, artifact)
  }
  expectRejected(node(c => { c.contractVersion = '2' }), 'unknown version')
  expectRejected(node(c => { c.contractVersion = 1 }), 'numeric version')
  expectRejected(node(c => { delete c.aspect }), 'missing key, no invented default')
  expectRejected(node(c => { c.binding = 'note' }), 'binding from another view')
  expectRejected(node(c => { c.binding = 'missing' }), 'undeclared binding')
  expectRejected(node((c, a) => { a.views[0].bindings.push({id: 'notes', source: 'record.query', recordType: 'note'}) }), 'ambiguous binding id')
  expectRejected(node((c, a) => { a.views[0].bindings[0].source = 'record.media' }), 'record.media is for galleries')
  expectRejected(node(c => { c.role = 'Poster' }), 'role case')
  expectRejected(node(c => { c.role = 'cover' }), 'role not joined by the binding')
  expectRejected(node(c => { c.variant = 'original' }), 'original in a list')
  expectRejected(node(c => { c.aspect = '16:9' }), 'package ratio')
  expectRejected(node(c => { c.altField = 'data.title' }), 'field path')
  expectRejected(node(c => { c.altField = 'constructor' }), 'constructor field')
  expectRejected(play(c => { c.posterRole = 'still' }), 'poster role not joined')
  expectRejected(play(c => { c.presentation = 'pictureInPicture' }), 'presentation')
  expectRejected(play(c => { c.autoplay = 'always' }), 'autoplay with sound')
  expectRejected(play(c => { c.autoplay = 'muted'; c.presentation = 'fullscreen' }), 'muted autoplay fullscreen')
  expectRejected(play(c => { c.loop = 'yes' }), 'non-boolean loop')
  expectRejected(play(c => { c.progress = 'analytics' }), 'progress as analytics')
  expectRejected(a => { governed(a); a.views[1].root.children.push(player()) }, 'two players in one view')
  expectRejected(a => { governed(a); a.views[1].states.error = player() }, 'second player in a view state')
})

test('the governed query extension is bounded and fail closed', () => {
  const query = (mutate: (query: Record<string, any>, artifact: Record<string, any>) => void) => (artifact: Record<string, any>) => {
    governed(artifact)
    mutate(artifact.views[0].bindings[0].query, artifact)
  }
  expectRejected(query(q => { q.mediaRoles = ['poster', 'video', 'still', 'cover', 'hero'] }), 'five roles')
  expectRejected(query(q => { q.mediaRoles = ['poster', 'poster'] }), 'duplicate role')
  expectRejected(query(q => { q.mediaRoles = [] }), 'empty roles')
  expectRejected(query(q => { q.mediaRoles = 'poster' }), 'roles not an array')
  expectRejected(query(q => { q.sort = 'data.episode' }), 'sort path')
  expectRejected(query(q => { q.direction = 'sideways' }), 'direction')
  expectRejected(query(q => { q.limit = 101 }), 'limit over 100')
  expectRejected(query(q => { q.limit = 0 }), 'limit zero')
  expectRejected(query(q => { q.filters = Object.fromEntries(Array.from({length: 7}, (_, i) => [`f${i}`, 'x'])) }), 'seven filters')
  expectRejected(query(q => { q.filters = {story: {routeParam: 'accountId'}} }), 'undeclared route param')
  expectRejected(query(q => { q.filters = {story: {routeParam: 'noteId', fallback: 'x'}} }), 'extra filter key')
  expectRejected(query(q => { q.filters = {story: {expression: 'record.id'}} }), 'expression filter')
  expectRejected(query(q => { q.filters = {tags: ['a']} }), 'array filter')
  expectRejected(query(q => { q.filters = {'data.state': 'published'} }), 'filter path')
  expectRejected(query(q => { q.continueWatching = true }), 'continue watching with a sort')
  expectRejected(query(q => { q.continueWatching = false }), 'continue watching false')
  expectRejected(a => { governed(a); a.views[1].bindings[0].query.sort = 'episode' }, 'sort on a detail binding')
  expectRejected(a => { governed(a); a.views[3].bindings[0].query = {mediaRoles: ['poster']} }, 'mediaRoles on settings')
})

test('governed media.attach is bounded; legacy attach stays attachment-only', () => {
  const attach = (mutate: (action: Record<string, any>) => void) => (artifact: Record<string, any>) => {
    governed(artifact)
    mutate(artifact.actions.at(-1))
  }
  expectRejected(attach(a => { a.mediaAttach.contractVersion = '2' }), 'unknown version')
  expectRejected(attach(a => { a.mediaAttach.role = 'Video' }), 'role')
  expectRejected(attach(a => { a.mediaAttach.accept = 'anything' }), 'accept')
  expectRejected(attach(a => { a.mediaAttach.cardinality = 'few' }), 'cardinality')
  expectRejected(attach(a => { a.mediaAttach.source = 'camera' }), 'source')
  expectRejected(attach(a => { a.mediaAttach.accept = 'file' }), 'photo library for a file')
  expectRejected(attach(a => { a.mediaAttach.maxBytes = 10 ** 12 }), 'package limit')
  expectRejected(attach(a => { delete a.recordType }), 'no record type')
  expectRejected(attach(a => { a.input = {defaults: {role: 'video'}} }), 'legacy input shaping')
  expectRejected(attach(a => { a.icon = 'https://example.com/i.png' }), 'remote icon')
  expectRejected(attach(a => { a.family = 'media.open' }), 'mediaAttach on media.open')
  expectOk(artifact => {
    governed(artifact)
    artifact.actions.at(-1).mediaAttach = {contractVersion: '1', role: 'attachment', accept: 'file', cardinality: 'many', source: 'files'}
  }, 'many files')
})
