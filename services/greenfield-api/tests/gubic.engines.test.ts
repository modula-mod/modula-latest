import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {gzipSync} from 'node:zlib'
import {describe, expect, it} from 'vitest'
import {
  GUBIC_ENGINE_DEFINITIONS,
  GUBIC_ENGINES,
  GUBIC_LATER_ENGINES,
  GUBIC_NON_ENGINE_RUNTIME_CATEGORIES,
  GUBIC_RUNTIME_CATEGORIES,
  gubicEngineAllowsGraphics,
  isGubicEngine,
  isGubicRuntimeCategory,
} from '@modula/greenfield-module-registry-contracts'
import * as manifest from '../src/gubic/manifest.js'
import {GubicManifestError, validateGubicManifest} from '../src/gubic/manifest.js'
import {assertWebGameRuntimeContract, verifyWebGameArchive} from '../src/modules/github-release-sync-service.js'

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

function runtime(overrides: Record<string, unknown> = {}): Record<string, any> {
  return {
    contractVersion: '1.0.0', type: 'web-mini-game', engine: 'html5', engineVersion: 'canvas-2d',
    entryPath: 'index.html', artifact: {path: 'game/game.tgz', sha256: 'a'.repeat(64), mediaType: 'application/vnd.modula.game-web+tgz'},
    compressedSizeLimitBytes: 50 * 1024 * 1024, minimumHostVersion: '>=1.1.0', offline: true,
    network: 'none', assetInventory: 'game.files.json', orientation: 'any', graphics: 'none', touchControls: 'pointer',
    ...overrides,
  }
}

function submission(engine: string) {
  return {
    schema: 'modula.gubic.game.v1', gameId: 'test.modula.gubic.reference-tap', version: '0.1.0', title: 'Reference Tap',
    genre: 'Arcade', categories: ['arcade'], runtime: {engine, entry: 'index.html', orientation: 'any'},
    bridge: {version: 1, capabilities: ['lifecycle']}, network: 'none', ageRating: '4+', monetisation: 'free', packageSizeBytes: 4096,
  }
}

function tarEntry(path: string, bytes: Buffer): Buffer {
  const header = Buffer.alloc(512)
  header.write(path, 0, 100)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.fill(' ', 148, 156)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return Buffer.concat([header, bytes, Buffer.alloc(Math.ceil(bytes.length / 512) * 512 - bytes.length)])
}

describe('GUBIC shared engine definition', () => {
  it('is the one list used by submission manifests, catalogue categories and signed ingestion', () => {
    expect([...GUBIC_ENGINES]).toEqual(['html5', 'phaser', 'playcanvas', 'retro-emulation'])
    expect(manifest.GUBIC_ENGINES).toBe(GUBIC_ENGINES)
    expect(manifest.GUBIC_LATER_ENGINES).toBe(GUBIC_LATER_ENGINES)
    expect(Object.keys(GUBIC_ENGINE_DEFINITIONS).sort()).toEqual([...GUBIC_ENGINES].sort())
    for (const engine of GUBIC_ENGINES) {
      expect(isGubicRuntimeCategory(GUBIC_ENGINE_DEFINITIONS[engine].catalogueRuntimeCategory)).toBe(true)
      expect(() => assertWebGameRuntimeContract(runtime({engine, graphics: GUBIC_ENGINE_DEFINITIONS[engine].graphics[0]}))).not.toThrow()
      // Retro submissions carry the emulation pin (see the test below);
      // the plain submission helper has none, so build the pinned input.
      const input = engine === 'retro-emulation'
        ? {...submission(engine), emulation: {core: 'mgba', coreRevision: 'c034660f007c543233f1cadeb0ca13c71afd8f41', licence: 'MPL-2.0', romBundled: false}}
        : submission(engine)
      expect(() => validateGubicManifest(input)).not.toThrow()
    }
    for (const later of GUBIC_LATER_ENGINES) expect(isGubicEngine(later)).toBe(false)
    expect(GUBIC_RUNTIME_CATEGORIES).toEqual([
      ...GUBIC_ENGINES.map(engine => GUBIC_ENGINE_DEFINITIONS[engine].catalogueRuntimeCategory),
      ...GUBIC_NON_ENGINE_RUNTIME_CATEGORIES,
    ])
  })

  it('matches the catalogue runtime_category CHECK constraint (078, extended by 140)', () => {
    const valuesOf = (file: string) => {
      const sql = readFileSync(join(import.meta.dirname, `../migrations/${file}`), 'utf8')
      const check = /runtime_category IN \(([^)]*)\)/.exec(sql)
      expect(check).not.toBeNull()
      return [...check![1]!.matchAll(/'([^']+)'/g)].map(match => match[1])
    }
    expect(valuesOf('078_gubic_game_catalogue.sql')).toEqual([
      'html5-javascript', 'phaser', 'playcanvas', 'browser-runtime', 'streamed',
    ])
    // Migration 140 is the live CHECK: it must carry every runtime category.
    expect(valuesOf('140_gubic_retro_emulation_runtime_category.sql')).toEqual([...GUBIC_RUNTIME_CATEGORIES])
    expect(GUBIC_RUNTIME_CATEGORIES).toContain('retro-emulation')
  })

  it('accepts every engine in a submission manifest (retro needs its emulation pin)', () => {
    for (const engine of GUBIC_ENGINES) {
      const input = engine === 'retro-emulation'
        ? {...submission(engine), emulation: {core: 'mgba', coreRevision: 'c034660f007c543233f1cadeb0ca13c71afd8f41', licence: 'MPL-2.0', romBundled: false}}
        : submission(engine)
      expect(() => validateGubicManifest(input), engine).not.toThrow()
    }
  })

  it('accepts a plain html5 web game at signed ingestion with either graphics mode', () => {
    expect(() => assertWebGameRuntimeContract(runtime())).not.toThrow()
    expect(() => assertWebGameRuntimeContract(runtime({graphics: 'webgl2'}))).not.toThrow()
    expect(gubicEngineAllowsGraphics('html5', 'none')).toBe(true)
  })

  it('rejects unknown, later-phase and Skia engines at ingestion and submission', () => {
    for (const engine of ['unity', 'skia', 'canvaskit', 'godot', 'mmorpg-client', 'HTML5', '', undefined]) {
      expect(() => assertWebGameRuntimeContract(runtime({engine})), String(engine)).toThrow(/runtime artifact contract is invalid/)
    }
    expect(() => validateGubicManifest(submission('unity'))).toThrow(GubicManifestError)
    expect(() => validateGubicManifest(submission('skia'))).toThrow(/runtime.engine must be one of html5, phaser, playcanvas/)
    expect(() => validateGubicManifest(submission('mmorpg-client'))).toThrow(/later phase/)
  })

  it('accepts retro-emulation at ingestion with graphics none, never webgl2', () => {
    expect(() => assertWebGameRuntimeContract(runtime({engine: 'retro-emulation', engineVersion: 'mgba@c034660f007c543233f1cadeb0ca13c71afd8f41', graphics: 'none'}))).not.toThrow()
    expect(() => assertWebGameRuntimeContract(runtime({engine: 'retro-emulation', graphics: 'webgl2'}))).toThrow(/contract is invalid/)
    expect(gubicEngineAllowsGraphics('retro-emulation', 'none')).toBe(true)
    expect(gubicEngineAllowsGraphics('retro-emulation', 'webgl2')).toBe(false)
  })

  it('requires the emulation pin on retro submissions and refuses it elsewhere', () => {
    const pin = {core: 'mgba', coreRevision: 'c034660f007c543233f1cadeb0ca13c71afd8f41', licence: 'MPL-2.0', romBundled: false}
    expect(() => validateGubicManifest(submission('retro-emulation'))).toThrow(/emulation is required/)
    expect(() => validateGubicManifest({...submission('retro-emulation'), emulation: pin})).not.toThrow()
    expect(() => validateGubicManifest({...submission('retro-emulation'), emulation: {...pin, romBundled: true}})).toThrow(/romBundled must be false/)
    expect(() => validateGubicManifest({...submission('retro-emulation'), emulation: {...pin, coreRevision: 'c034660f'}})).toThrow(/40-hex/)
    expect(() => validateGubicManifest({...submission('retro-emulation'), emulation: {...pin, licence: 'GPL-2.0'}})).toThrow(/MPL-2.0/)
    expect(() => validateGubicManifest({...submission('html5'), emulation: pin})).toThrow(/only accepted for retro-emulation/)
  })

  it('keeps per-engine graphics rules (PlayCanvas still requires WebGL2)', () => {
    expect(() => assertWebGameRuntimeContract(runtime({engine: 'playcanvas', graphics: 'none'}))).toThrow(/contract is invalid/)
    expect(() => assertWebGameRuntimeContract(runtime({engine: 'playcanvas', graphics: 'webgl2'}))).not.toThrow()
    expect(() => assertWebGameRuntimeContract(runtime({graphics: 'webgpu'}))).toThrow(/contract is invalid/)
  })

  it('still requires the runtime dependency for contract 1.1.0', () => {
    const externalised = runtime({contractVersion: '1.1.0', runtimeDependency: {packageId: 'test.modula.gubic.runtime', versionRange: '^1.0.0'}})
    expect(() => assertWebGameRuntimeContract(externalised, {dependencies: []})).toThrow(/dependency closure/)
    expect(() => assertWebGameRuntimeContract(externalised, {dependencies: [{packageId: 'test.modula.gubic.runtime', versionRange: '^1.0.0'}]})).not.toThrow()
  })

  it('keeps the WebAssembly ban for html5 game archives', () => {
    const html = Buffer.from('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; connect-src \'none\'; base-uri \'none\'; worker-src \'none\'; object-src \'none\'">')
    const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const inventory = Buffer.from(JSON.stringify({schema: 'modula.game-files.1', files: {'index.html': sha256(html), 'canvaskit.wasm': sha256(wasm)}}))
    const archive = gzipSync(Buffer.concat([tarEntry('index.html', html), tarEntry('canvaskit.wasm', wasm), tarEntry('game.files.json', inventory), Buffer.alloc(1024)]))
    expect(() => verifyWebGameArchive(archive)).toThrow(/unsafe|native|forbidden/i)
  })

  it('admits a wasm core only for a retro-emulation archive with a pinned game.json', () => {
    const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const gameJson = Buffer.from(JSON.stringify({schema: 'modula.gubic.game-runtime.v1', engine: 'retro-emulation', core: 'mgba', coreRevision: 'c034660f007c543233f1cadeb0ca13c71afd8f41', licence: 'MPL-2.0', romBundled: false}))
    const html = Buffer.from('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\' \'wasm-unsafe-eval\'; connect-src \'self\'; base-uri \'none\'; worker-src \'none\'; object-src \'none\'">')
    const files: Record<string, Buffer> = {'index.html': html, 'mgba.wasm': wasm, 'game.json': gameJson}
    const inventory = Buffer.from(JSON.stringify({schema: 'modula.game-files.1', files: Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, sha256(bytes)]))}))
    const archive = gzipSync(Buffer.concat([...Object.entries(files).map(([path, bytes]) => tarEntry(path, bytes)), tarEntry('game.files.json', inventory), Buffer.alloc(1024)]))
    expect(() => verifyWebGameArchive(archive, 'retro-emulation')).not.toThrow()
    // Same bytes, no engine context or a non-retro engine: still refused.
    expect(() => verifyWebGameArchive(archive)).toThrow(/Unsafe web game member|must not allow 'wasm-unsafe-eval'|forbidden native payload/)
    expect(() => verifyWebGameArchive(archive, 'html5')).toThrow(/Unsafe web game member|must not allow 'wasm-unsafe-eval'|forbidden native payload/)
  })

  it('refuses a retro archive without game.json, and any archive carrying a ROM or BIOS', () => {
    const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    const html = Buffer.from('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\' \'wasm-unsafe-eval\'; connect-src \'self\'; base-uri \'none\'; worker-src \'none\'; object-src \'none\'">')
    const build = (extra: Record<string, Buffer>) => {
      const files: Record<string, Buffer> = {'index.html': html, 'mgba.wasm': wasm, ...extra}
      const inventory = Buffer.from(JSON.stringify({schema: 'modula.game-files.1', files: Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, sha256(bytes)]))}))
      return gzipSync(Buffer.concat([...Object.entries(files).map(([path, bytes]) => tarEntry(path, bytes)), tarEntry('game.files.json', inventory), Buffer.alloc(1024)]))
    }
    expect(() => verifyWebGameArchive(build({}), 'retro-emulation')).toThrow(/lacks game\.json/)
    const gameJson = Buffer.from(JSON.stringify({schema: 'modula.gubic.game-runtime.v1', engine: 'retro-emulation', core: 'mgba', coreRevision: 'c034660f007c543233f1cadeb0ca13c71afd8f41', licence: 'MPL-2.0', romBundled: false}))
    expect(() => verifyWebGameArchive(build({'game.json': gameJson, 'game.gba': Buffer.from([0x2e, 0x00, 0x00, 0xea])}), 'retro-emulation')).toThrow(/Unsafe web game member/)
    expect(() => verifyWebGameArchive(build({'game.json': gameJson, 'bios.bin': Buffer.alloc(16 * 1024)}), 'retro-emulation')).toThrow(/Unsafe web game member/)
  })
})
