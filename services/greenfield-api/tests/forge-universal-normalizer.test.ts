/**
 * Publish-path tolerance: `normalizeModuleManifest` must not crash on
 * kind-aware manifests (panel / game / MV3 extension), which omit whole
 * sections a module manifest always carries (`license`, `trust`,
 * `compatibility`, `contributions`, `publisher`, `integrity`).
 *
 * Regression test for the manifest-normalizer.ts:190 fix (2026-12-06): the
 * registry `getModule` path calls this normalizer for ANY published release,
 * with no kind filter, so a published panel/game/extension 500'd the
 * module-detail endpoint — first at `cloneJson(source.permissions)`, then at
 * `legacyContributionItems` (`contributions` undefined), then at the
 * `compatibility` matrix and the `trust`/`license` block.
 *
 * Pure function, no DB: the manifests are Forge-generated in-test.
 */
import {describe, expect, it} from 'vitest'
import {generateForgeContribution, parseForgeDraftInput} from '../src/forge/codegen.js'
import {normalizeModuleManifest} from '../src/modules/manifest-normalizer.js'
import type {GreenfieldModuleManifest} from '@modula/greenfield-module-manifest'

const PANEL = {
  contributionType: 'panel', template: 'scratchpad', moduleId: 'digital.modula.panel.test-notes',
  version: '1.0.0', name: 'Test Notes', description: 'A scratchpad panel.',
  permissions: [], surface: 'composer.media-panel', systemImage: 'note.text', frameHeightPt: 300,
  items: {fields: [{name: 'body', type: 'string'}]},
}

const GAME = {
  contributionType: 'game', template: 'arcade', moduleId: 'digital.modula.game-test-arcade',
  version: '1.0.0', name: 'Test Arcade', description: 'A deterministic arcade game.',
  permissions: [], game: {grid: {w: 20, h: 20}, lives: 3, collectible: 'pellet', hazard: 'wall'},
}

const EXTENSION = {
  contributionType: 'extension', template: 'notes', moduleId: 'digital.modula.extension.test-notes',
  version: '1.0.0', name: 'Test Notes', description: 'Per-URL notes.',
  permissions: ['activeTab', 'storage'], matches: ['https://*/*'],
  popup: {blocks: [{kind: 'heading', label: 'Notes', props: {text: 'Notes'}}]},
}

const MODULE = {
  contributionType: 'module', template: 'records', moduleId: 'digital.modula.test-records',
  version: '1.0.0', name: 'Test Records', description: 'A records module.',
  permissions: [],
  collections: [{id: 'items', title: 'Items', fields: [{name: 'notes', type: 'string'}]}],
}

function normalize(draft: unknown, options?: {manifestSha256: string; releaseSha256: string}) {
  const generated = generateForgeContribution(parseForgeDraftInput(draft))
  return normalizeModuleManifest(
    generated.manifest as unknown as GreenfieldModuleManifest,
    options ?? {manifestSha256: generated.packageSha256, releaseSha256: generated.packageSha256},
  )
}

describe('normalizeModuleManifest tolerates kind-aware manifests', () => {
  it.each([
    ['panel', PANEL],
    ['game', GAME],
    ['extension', EXTENSION],
    ['module', MODULE],
  ])('%s manifest normalizes without throwing', (_kind, draft) => {
    const normalized = normalize(draft)
    // Panel and module manifests carry a top-level moduleId; the game
    // derives it from the MPS identity block; the MV3 extension manifest
    // carries no id at all (the registry row holds it).
    const expectedId = _kind === 'extension' ? '' : (draft as {moduleId: string}).moduleId
    expect(normalized.identity.moduleId).toBe(expectedId)
    expect(normalized.versions.moduleVersion).toBe('1.0.0')
    // Kind-aware manifests carry no module licence/trust block by design;
    // the normalized form reflects the first-party Forge import, not a crash.
    expect(normalized.trust.requestedLevel).toBe('firstParty')
    expect(normalized.trust.licenseStatus).toBe('firstParty')
    expect(Array.isArray(normalized.compatibility.matrix.platforms)).toBe(true)
  })

  it('panel and extension declare no compatibility constraint', () => {
    for (const draft of [PANEL, EXTENSION]) {
      const normalized = normalize(draft)
      expect(normalized.compatibility.matrix.platforms).toEqual([])
      expect(normalized.compatibility.matrix.greenfieldVersion).toBeUndefined()
    }
  })

  it('game manifest reports its MPS licence SPDX and platforms', () => {
    const normalized = normalize(GAME)
    expect(normalized.trust.licenseSpdx).toBe('MIT')
    expect(normalized.trust.evidenceIds).toContain('LICENSE')
    expect(normalized.compatibility.matrix.platforms).toEqual(['ios', 'android', 'web'])
    // The MPS shape carries `greenfieldProtocol`, not `minimumGreenfieldVersion`:
    // the matrix omits the version floor instead of inventing `>=undefined`.
    expect(normalized.compatibility.matrix.greenfieldVersion).toBeUndefined()
  })

  it('module manifest output is unchanged', () => {
    const normalized = normalize(MODULE)
    expect(normalized.trust.requestedLevel).toBe('firstParty')
    expect(normalized.trust.licenseStatus).toBe('firstParty')
    expect(normalized.compatibility.matrix.greenfieldVersion).toBe('>=0.1.0')
    expect(normalized.compatibility.matrix.platforms).toContain('ios')
  })

  it('normalizes without release-record options (integrity fallback)', () => {
    // No options: the game/extension manifests carry no `integrity` block,
    // so the checksum falls back to the manifest hash instead of crashing.
    for (const draft of [GAME, EXTENSION]) {
      const generated = generateForgeContribution(parseForgeDraftInput(draft))
      const normalized = normalizeModuleManifest(generated.manifest as unknown as GreenfieldModuleManifest)
      // The game derives its id from the MPS identity block; the extension
      // manifest carries no id, so the normalized form records an empty one.
      const expectedId = draft === GAME ? (draft as {moduleId: string}).moduleId : ''
      expect(normalized.identity.moduleId).toBe(expectedId)
      expect(normalized.artifact.checksumSource).toBe('source-manifest')
    }
  })
})
