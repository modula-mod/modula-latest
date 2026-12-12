/**
 * Find 172 — measured Forge size report, no new budgets.
 *
 * Pure, no DB. One real generated draft of every contribution type goes
 * through the dispatcher, so the report asserted here is the one
 * ForgeService stores in validation_json. Oversize cases pad the
 * generated payload (codegen templates cannot reach the limits), which
 * is exactly the gap being closed: before this check a panel, plugin
 * or extension payload was not measured at all and a tool payload rode
 * outside the envelope its size check read.
 *
 * Every template still passing is proven by forge-universal-codegen,
 * whose round-trips validate through the same dispatcher; this file
 * proves the report's shape, sums and failure wording.
 */
import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {
  FORGE_GAME_ARTIFACT_LIMIT_BYTES,
  FORGE_PACKAGE_LIMIT_BYTES,
  generateForgeContribution,
  parseForgeDraftInput,
  resolveForgeOpeningAssets,
  validateGeneratedContribution,
  type ForgeDraftInput,
  type ForgeGeneratedContribution,
  type ForgeMeasuredSizeReport,
} from '../src/forge/codegen.js'
import {hostSurfaceFromManifest} from '../src/forge/codegen-tool.js'
import {sha256Hex} from '../src/forge/codegen-shared.js'

const fixtureSurface = hostSurfaceFromManifest(
  JSON.parse(readFileSync(new URL('./fixtures/fixture-host.module.json', import.meta.url), 'utf8')) as Record<string, unknown>,
)

const DRAFTS: Record<string, Record<string, unknown>> = {
  module: {
    contributionType: 'module', template: 'basic', moduleId: 'digital.modula.test-measured',
    version: '1.0.0', name: 'Measured', description: 'A basic module for the measured-size report.',
    permissions: [],
    blocks: [{kind: 'heading', label: 'Welcome'}, {kind: 'text', label: 'Hello, Modula'}],
  },
  panel: {
    contributionType: 'panel', template: 'utility', moduleId: 'digital.modula.panel.test-measured',
    version: '1.0.0', name: 'Measured panel', description: 'A utility panel for the measured-size report.',
    permissions: [], surface: 'composer.media-panel',
    utility: {kind: 'calculator', spec: {operations: ['add', 'subtract', 'multiply', 'divide']}},
  },
  game: {
    contributionType: 'game', template: 'board', moduleId: 'digital.modula.game.test-measured',
    version: '1.0.0', name: 'Measured game', description: 'A board game for the measured-size report.',
    permissions: [],
    game: {board: {w: 8, h: 8}, pieces: ['pawn', 'rook', 'king'], winCondition: 'checkmate'},
  },
  plugin: {
    contributionType: 'plugin', template: 'digest', moduleId: 'modula.plugin.test-measured',
    version: '1.0.0', name: 'Measured plugin', description: 'A digest plugin for the measured-size report.',
    permissions: [
      {permission: 'records:module.digital.modula.crm.deals:read', reason: 'Read records'},
      {permission: 'records:module.digital.modula.crm.deals:write', reason: 'Write records'},
    ],
    target: {moduleId: 'digital.modula.crm', versionRange: '^1.0.0', collection: 'deals'},
    digest: {collections: ['deals'], window: 'daily', includeCounts: true},
    bindings: [{collection: 'digital.modula.crm.deals', mode: 'read', via: 'records', capabilities: ['records.read']}],
  },
  extension: {
    contributionType: 'extension', template: 'dark-mode', moduleId: 'digital.modula.extension.test-measured',
    version: '1.0.0', name: 'Measured extension', description: 'A dark-mode extension for the measured-size report.',
    permissions: ['activeTab', 'storage'], matches: ['https://*/*'],
    darkMode: {css: 'html { background: #111; color: #eee; }'},
  },
  // The stored formatter tool draft, as in forge-universal-codegen.
  tool: {
    moduleId: 'digital.modula.tool.fixture-notes-format', contributionType: 'tool', template: 'formatter',
    version: '1.0.0', name: 'Fixture Notes Formatter',
    description: 'Local formatting transforms for Fixture Notes — no model, no network.',
    permissions: [
      {permission: 'records:module.digital.modula.fixture-notes.note:read', reason: 'Read notes to format them'},
      {permission: 'records:module.digital.modula.fixture-notes.note:write', reason: 'Write formatted notes back through the host function'},
    ],
    host: {moduleId: 'digital.modula.fixture-notes', versionRange: '^1.0.0'},
    contributions: [
      {id: 'digital.modula.tool.fixture-notes-format.contrib.title-case', title: 'Title Case', kind: 'toolbar.action', extensionPoint: 'digital.modula.fixture-notes.editor.toolbar', actionId: 'format-title-case', requiredCapability: 'notes.editor.contribute'},
      {id: 'digital.modula.tool.fixture-notes-format.contrib.markdown-cleanup', title: 'Clean Up Markdown', kind: 'toolbar.action', extensionPoint: 'digital.modula.fixture-notes.editor.toolbar', actionId: 'format-markdown-cleanup', requiredCapability: 'notes.editor.contribute'},
    ],
    operations: [
      {id: 'title-case', kind: 'title-case', contributionId: 'digital.modula.tool.fixture-notes-format.contrib.title-case', input: 'selection', output: 'preview'},
      {id: 'markdown-cleanup', kind: 'markdown-cleanup', contributionId: 'digital.modula.tool.fixture-notes-format.contrib.markdown-cleanup', input: 'selection', output: 'preview'},
    ],
    bindings: [
      {collection: 'digital.modula.fixture-notes.note', mode: 'read', via: 'records', capabilities: ['records.read']},
      {collection: 'digital.modula.fixture-notes.note', mode: 'write', via: 'function', functionId: 'note-update', capabilities: ['records.write']},
    ],
  },
}

function build(type: string): {input: ForgeDraftInput; generated: ForgeGeneratedContribution} {
  const input = parseForgeDraftInput(DRAFTS[type]!)
  return {input, generated: generateForgeContribution(input, {hostSurface: fixtureSurface})}
}

function measured(input: ForgeDraftInput, generated: ForgeGeneratedContribution) {
  const result = validateGeneratedContribution(input, generated, {hostSurface: fixtureSurface})
  const check = result.checks.find(candidate => candidate.id === 'measured-size')!
  return {result, check, report: check.details as ForgeMeasuredSizeReport}
}

function withPayload(generated: ForgeGeneratedContribution, path: string, bytes: number): ForgeGeneratedContribution {
  const buffer = Buffer.alloc(bytes, 0x78)
  return {...generated, files: [...generated.files, {path, bytes: buffer, sha256: sha256Hex(buffer)}]}
}

describe('find 172 measured Forge size', () => {
  it.each(Object.keys(DRAFTS))('%s reports its actual bytes and passes the existing limit', type => {
    const {input, generated} = build(type)
    const {result, check, report} = measured(input, generated)
    expect(result.passed, JSON.stringify(result.checks.filter(c => !c.passed))).toBe(true)
    expect(check.passed).toBe(true)
    expect(report.schema).toBe('modula.forge-measured-size.1')
    expect(report.contributionType).toBe(type)
    expect(report.canonicalPackageBytes).toBe(generated.packageBytes.length)
    expect(report.productManifestBytes).toBe(generated.productManifestBytes.length)
    expect(report.frontendContractBytes).toBe(generated.frontendBytes ? generated.frontendBytes.length : null)
    // Every payload file by path, with the bytes it actually carries.
    expect(report.payloadFiles).toEqual(
      generated.files.map(file => ({path: file.path, bytes: file.bytes.length})).sort((a, b) => a.path.localeCompare(b.path)),
    )
    expect(report.payloadBytes).toBe(generated.files.reduce((total, file) => total + file.bytes.length, 0))
    expect(report.openingMedia).toEqual({assets: [], totalBytes: 0})
    expect(report.overageBytes).toBe(0)
    if (type === 'game') {
      expect(report.limit).toBe('game-artifact')
      expect(report.limitBytes).toBe(FORGE_GAME_ARTIFACT_LIMIT_BYTES)
    } else {
      expect(report.limit).toBe('generator')
      expect(report.limitBytes).toBe(FORGE_PACKAGE_LIMIT_BYTES)
      expect(report.game).toBeUndefined()
      // Package + frontend contract (shipped separately at publish) +
      // payload + opening media. The product manifest is reported but
      // not added: its content is already in the canonical package.
      expect(report.measuredBytes).toBe(
        report.canonicalPackageBytes + (report.frontendContractBytes ?? 0) + report.payloadBytes + report.openingMedia.totalBytes,
      )
    }
    // The report is what validation_json stores: plain JSON, no buffers.
    expect(JSON.parse(JSON.stringify(check)).details).toEqual(report)
  })

  it('types with payload files really have them measured, and the frontend is not a fake zero', () => {
    for (const type of ['panel', 'game', 'plugin', 'extension', 'tool']) {
      const {input, generated} = build(type)
      expect(measured(input, generated).report.payloadBytes, type).toBeGreaterThan(0)
    }
    const panel = build('panel')
    expect(measured(panel.input, panel.generated).report.frontendContractBytes).toBeNull()
    for (const type of ['module', 'tool']) {
      const {input, generated} = build(type)
      expect(measured(input, generated).report.frontendContractBytes, type).toBeGreaterThan(0)
    }
  })

  it('a game tgz is measured once, apart from its members', () => {
    const {input, generated} = build('game')
    const {report} = measured(input, generated)
    const tgz = generated.files.find(file => file.path === 'game/game.tgz')!
    const members = generated.files.filter(file => file.path !== 'game/game.tgz')
    expect(report.game).toEqual({
      artifactPath: 'game/game.tgz',
      artifactBytes: tgz.bytes.length,
      memberBytes: members.reduce((total, file) => total + file.bytes.length, 0),
      downloadBytes: generated.packageBytes.length + tgz.bytes.length,
      storedBytes: generated.packageBytes.length + members.reduce((total, file) => total + file.bytes.length, 0) + tgz.bytes.length,
    })
    // The limit reads the compressed artifact alone — never artifact
    // plus the members already inside it.
    expect(report.measuredBytes).toBe(tgz.bytes.length)
    expect(report.payloadBytes).toBe(report.game!.memberBytes + tgz.bytes.length)
  })

  it('an oversized game artifact fails naming the tgz, the overage and its members', () => {
    const {input, generated} = build('game')
    const padded = {
      ...generated,
      files: generated.files.map(file =>
        file.path === 'game/game.tgz' ? {...file, bytes: Buffer.alloc(FORGE_GAME_ARTIFACT_LIMIT_BYTES + 7, 0x78)} : file,
      ),
    }
    const {result, check, report} = measured(input, padded)
    expect(result.passed).toBe(false)
    expect(check.passed).toBe(false)
    expect(report.overageBytes).toBe(7)
    expect(check.failures.join(' ')).toContain('game/game.tgz')
    expect(check.failures.join(' ')).toContain('7 bytes over the 50 MiB game artifact limit')
    expect(check.failures.join(' ')).toContain('(uncompressed member)')
  })

  it.each(['panel', 'plugin', 'extension', 'tool'])(
    '%s payload bytes now count toward the already-declared generator limit',
    type => {
      const {input, generated} = build(type)
      const before = measured(input, generated).report
      const {result, check, report} = measured(
        input,
        withPayload(generated, 'src/huge-payload.ts', FORGE_PACKAGE_LIMIT_BYTES - before.measuredBytes + 123),
      )
      expect(result.passed).toBe(false)
      expect(check.passed).toBe(false)
      expect(report.measuredBytes).toBe(FORGE_PACKAGE_LIMIT_BYTES + 123)
      expect(report.overageBytes).toBe(123)
      expect(check.failures.join(' ')).toContain('123 bytes over the 10 MiB generator limit')
      expect(check.failures.join(' ')).toContain('src/huge-payload.ts')
      expect(report.payloadFiles).toContainEqual({
        path: 'src/huge-payload.ts',
        bytes: FORGE_PACKAGE_LIMIT_BYTES - before.measuredBytes + 123,
      })
    },
  )

  it('exactly at the generator limit passes; one byte over fails by one', () => {
    const {input, generated} = build('panel')
    const room = FORGE_PACKAGE_LIMIT_BYTES - measured(input, generated).report.measuredBytes
    expect(measured(input, withPayload(generated, 'src/filler.ts', room)).check.passed).toBe(true)
    const over = measured(input, withPayload(generated, 'src/filler.ts', room + 1))
    expect(over.check.passed).toBe(false)
    expect(over.report.overageBytes).toBe(1)
  })

  it('opening media totals match the resolved uploads, not the declaration alone', () => {
    const splashSha = 'a'.repeat(64)
    const parsed = parseForgeDraftInput({
      ...DRAFTS.module,
      // No sizeBytes declared: only the stored upload knows the size.
      opening: {splash: {title: 'Opening', durationMs: 1200, media: {path: 'assets/splash.png', sha256: splashSha, kind: 'image'}}},
    })
    const resolved = resolveForgeOpeningAssets(
      parsed,
      new Map([['splash.media', {slot: 'splash.media', sha256: splashSha, sizeBytes: 2048, mime: 'image/png'}]]),
    )
    const generated = generateForgeContribution(resolved)
    const {check, report} = measured(resolved, generated)
    expect(check.passed).toBe(true)
    expect(report.openingMedia).toEqual({
      assets: [{slot: 'splash.media', path: 'assets/splash.png', bytes: 2048}],
      totalBytes: 2048,
    })
    expect(report.measuredBytes).toBe(
      report.canonicalPackageBytes + (report.frontendContractBytes ?? 0) + report.payloadBytes + 2048,
    )
  })

  it('unresolved opening media fails closed by name instead of counting as zero', () => {
    const parsed = parseForgeDraftInput({
      ...DRAFTS.module,
      opening: {splash: {title: 'Opening', durationMs: 1200, media: {path: 'assets/splash.png', sha256: 'a'.repeat(64), kind: 'image'}}},
    })
    const {result, check} = measured(parsed, generateForgeContribution(parsed))
    expect(result.passed).toBe(false)
    expect(check.passed).toBe(false)
    expect(check.failures.join(' ')).toContain('assets/splash.png')
    expect(check.failures.join(' ')).toContain('no resolved upload size')
  })

  it('validation changes no package bytes or hash', () => {
    for (const type of Object.keys(DRAFTS)) {
      const {input, generated} = build(type)
      const bytesBefore = Buffer.from(generated.packageBytes)
      const filesBefore = generated.files.map(file => Buffer.from(file.bytes))
      const {result} = measured(input, generated)
      expect(generated.packageBytes.equals(bytesBefore), type).toBe(true)
      expect(generated.files.every((file, index) => file.bytes.equals(filesBefore[index]!)), type).toBe(true)
      expect(result.packageSha256).toBe(generated.packageSha256)
      expect(sha256Hex(generated.packageBytes)).toBe(generated.packageSha256)
      expect(generateForgeContribution(input, {hostSurface: fixtureSurface}).packageSha256).toBe(generated.packageSha256)
    }
  })
})
