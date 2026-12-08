/**
 * Browser-extension projection mapping (design §1.3 B1–B3, §3.3).
 *
 * Pure unit suite — no database. `toBrowserExtensionCatalogueItem` is a
 * pure function of the published row, the catalogue trust and the verified
 * release signature; the DB-backed join is covered by the Forge publish
 * test (forge-codegen-publish.test.ts) and the route shape by
 * browser-extensions.test.ts.
 */
import {describe, expect, it} from 'vitest'
import {
  browserExtensionsCapabilities,
  isBrowserExtensionManifest,
  selectBrowserExtensionRows,
  toBrowserExtensionCatalogueItem,
  type BrowserExtensionCatalogueItem,
} from '../src/extensions/browser-extensions.js'

const row = (manifest: Record<string, unknown>, slug = 'modula.reference.tracker-block', version = '1.0.0') => ({
  slug,
  version,
  manifest,
})

describe('browser-extension projection mapping (B1–B3)', () => {
  it('emits the native manifest shape from a browser section', () => {
    const item = toBrowserExtensionCatalogueItem(
      row({
        name: 'Tracker Block',
        version: '1.0.0',
        description: 'Blocks known tracker hosts.',
        publisher: {displayName: 'Modula'},
        browser: {
          matches: ['*.example.com', 'Example.ORG'],
          blockRules: [{trigger: {'url-filter': '.*tracker.*'}, action: {type: 'block'}}],
          css: 'body {}',
          pageActions: [{id: 'open', title: 'Open', kind: 'share_to_modula'}],
          reader: {hideImages: true, font: 'serif'},
          publisherName: 'Modula',
          summary: 'Blocks known tracker hosts.',
        },
      }),
      'firstParty',
      {reviewStatus: 'approved', signature: 'abc'},
    )
    expect(item).toEqual({
      id: 'modula.reference.tracker-block',
      name: 'Tracker Block',
      version: '1.0.0',
      schemaVersion: 1,
      matches: ['*.example.com', 'example.org'],
      blockRules: [{trigger: {'url-filter': '.*tracker.*'}, action: {type: 'block'}}],
      css: 'body {}',
      pageActions: [{id: 'open', title: 'Open', kind: 'share_to_modula'}],
      reader: {hideImages: true, font: 'serif'},
      publisherName: 'Modula',
      summary: 'Blocks known tracker hosts.',
      reviewStatus: 'approved',
      signature: 'abc',
      declarativeNetRequest: [],
      hostPermissions: [],
      trusted: true,
    })
  })

  it('falls back to legacy fields when there is no browser section', () => {
    const item = toBrowserExtensionCatalogueItem(
      row({name: 'Legacy', version: '1.0.0', declarativeNetRequest: [{id: 1}], hostPermissions: ['https://*/*']}),
      'verifiedPublisher',
    )
    expect(item.matches).toEqual(['https://*/*'])
    expect(item.blockRules).toEqual([{id: 1}])
    expect(item.trusted).toBe(true)
    expect(item.reviewStatus).toBeUndefined()
    expect(item.signature).toBeUndefined()
  })

  it('prefers the browser section over legacy fields', () => {
    const item = toBrowserExtensionCatalogueItem(
      row({
        name: 'Both',
        version: '1.0.0',
        declarativeNetRequest: [{id: 9}],
        hostPermissions: ['legacy.example.com'],
        browser: {matches: ['*.example.com'], blockRules: [{id: 1}]},
      }),
      'firstParty',
    )
    expect(item.matches).toEqual(['*.example.com'])
    expect(item.blockRules).toEqual([{id: 1}])
    // Legacy fields are still emitted for back-compat.
    expect(item.declarativeNetRequest).toEqual([{id: 9}])
    expect(item.hostPermissions).toEqual(['legacy.example.com'])
  })

  it('never emits reviewStatus/signature without a verified signature', () => {
    const item = toBrowserExtensionCatalogueItem(
      row({name: 'Unsigned', version: '1.0.0', browser: {matches: ['*']}}),
      'firstParty',
    )
    expect(item.reviewStatus).toBeUndefined()
    expect(item.signature).toBeUndefined()
    expect(item.matches).toEqual(['*'])
  })

  it('falls back to the module publisher and description for display fields', () => {
    const item = toBrowserExtensionCatalogueItem(
      row({
        name: 'X',
        version: '1.0.0',
        description: 'Module description.',
        publisher: {displayName: 'Acme'},
        browser: {matches: ['*']},
      }),
      'firstParty',
    )
    expect(item.publisherName).toBe('Acme')
    expect(item.summary).toBe('Module description.')
  })

  it('trust derives from the catalogue trust level only', () => {
    for (const trust of ['firstParty', 'verifiedPublisher']) {
      expect(toBrowserExtensionCatalogueItem(row({name: 'X', version: '1.0.0'}), trust).trusted).toBe(true)
    }
    for (const trust of ['reviewedCommunity', 'untrustedManifest', null]) {
      expect(toBrowserExtensionCatalogueItem(row({name: 'X', version: '1.0.0'}), trust).trusted).toBe(false)
    }
  })

  it('a malformed stored manifest projects as an empty manifest, never throws', () => {
    const item = toBrowserExtensionCatalogueItem({slug: 'x', version: '1.0.0', manifest: '{not json'}, null)
    expect(item).toMatchObject({id: 'x', name: 'x', matches: [], blockRules: [], trusted: false})
  })
})

describe('browser-extension manifest detection (lifecycle carve-out)', () => {
  it('detects the browser section, the contribution group and legacy fields', () => {
    expect(isBrowserExtensionManifest({browser: {matches: ['*']}})).toBe(true)
    expect(isBrowserExtensionManifest({contributions: {browserExtensions: [{extensionId: 'x'}]}})).toBe(true)
    expect(isBrowserExtensionManifest({declarativeNetRequest: [{id: 1}]})).toBe(true)
    expect(isBrowserExtensionManifest({hostPermissions: ['https://*/*']})).toBe(true)
    expect(isBrowserExtensionManifest({name: 'plain module'})).toBe(false)
    expect(isBrowserExtensionManifest(null)).toBe(false)
    expect(isBrowserExtensionManifest({contributions: {browserExtensions: []}})).toBe(false)
  })
})

describe('browser-extension capabilities probe (pure)', () => {
  it('is enabled exactly when at least one item is host-loadable: trusted AND approved-signed (B-D2)', () => {
    const trusted: BrowserExtensionCatalogueItem = {
      id: 'x',
      name: 'X',
      version: '1.0.0',
      schemaVersion: 1,
      matches: [],
      blockRules: [],
      declarativeNetRequest: [],
      hostPermissions: [],
      trusted: true,
    }
    expect(browserExtensionsCapabilities([])).toEqual({enabled: false, schemaVersion: 1})
    expect(browserExtensionsCapabilities([{...trusted, trusted: false}])).toEqual({enabled: false, schemaVersion: 1})
    // Trusted but unsigned: the native host drops it, so the probe must not
    // claim enabled — that was the B-D2 phantom-extension bug.
    expect(browserExtensionsCapabilities([trusted])).toEqual({enabled: false, schemaVersion: 1})
    expect(browserExtensionsCapabilities([{...trusted, reviewStatus: 'approved', signature: 'sig'}])).toEqual({
      enabled: true,
      schemaVersion: 1,
    })
    expect(
      browserExtensionsCapabilities([{...trusted, trusted: false, reviewStatus: 'approved', signature: 'sig'}]),
    ).toEqual({enabled: false, schemaVersion: 1})
  })
})

describe('browser-extension catalogue selection (B-D2)', () => {
  it('drops manifests that declare no browser-extension behaviour', () => {
    const rows = selectBrowserExtensionRows([
      row({name: 'Vault Notes', version: '2.1.0'}, 'digital.modula.vault-notes', '2.1.0'),
      row({name: 'Blocker', browser: {matches: ['*.example.com']}}, 'modula.blocker', '1.0.0'),
      row({name: 'Legacy', hostPermissions: ['https://*/*']}, 'modula.legacy', '1.0.0'),
    ])
    expect(rows.map(r => r.slug)).toEqual(['modula.blocker', 'modula.legacy'])
  })

  it('keeps only the latest published version per slug', () => {
    const manifest = {browser: {matches: ['*.example.com']}}
    const rows = selectBrowserExtensionRows([
      row(manifest, 'modula.blocker', '1.0.0'),
      row(manifest, 'modula.blocker', '1.10.0'),
      row(manifest, 'modula.blocker', '1.2.0'),
      row(manifest, 'modula.other', '0.9.0'),
    ])
    expect(rows.map(r => r.slug + '@' + r.version)).toEqual(['modula.blocker@1.10.0', 'modula.other@0.9.0'])
  })
})
