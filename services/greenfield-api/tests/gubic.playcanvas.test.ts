/**
 * Slice 2 — PlayCanvas: the real Orbit Arena 3D 0.3.0 package passes the
 * server-side ingestion gates, and the defects the proof found stay caught.
 *
 * No database: these are the pure gates (verifyWebGameArchive,
 * assertWebGameRuntimeContract, validateGubicManifest) run against the real
 * built game.tgz + the real committed product JSON. The full path
 * (fetchVerified -> sync publish -> catalogue -> submit -> approve ->
 * install-plan -> install -> play) is locked by
 * gubic.playcanvas-publish-order.integration.test.ts.
 */
import {createHash} from 'node:crypto'
import {describe, expect, it} from 'vitest'
import {
  assertWebGameRuntimeContract,
  verifyWebGameArchive,
} from '../src/modules/github-release-sync-service.js'
import {validateGubicManifest} from '../src/gubic/manifest.js'
import {
  PLAYCANVAS_ENGINE,
  PLAYCANVAS_ENGINE_VERSION,
  PLAYCANVAS_GAME_ID,
  PLAYCANVAS_GAME_TGZ_SHA256,
  PLAYCANVAS_VERSION,
  buildGameArchive,
  playcanvasSubmissionManifest,
  readPlaycanvasGameArchive,
  readPlaycanvasProduct,
} from './helpers/gubic-playcanvas-package-fixture.js'

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; " +
  "media-src 'self' blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; worker-src 'none'; form-action 'none'"

const goodIndex = (csp: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">` +
  `<title>Orbit Arena 3D</title></head><body><div id="app"></div><script src="./gubic-boot.js"></script>` +
  `<script type="module" src="./assets/index.js"></script></body></html>`

describe('GUBIC PlayCanvas sample (Orbit Arena 3D 0.3.0, real package)', () => {
  it('the real game.tgz passes verifyWebGameArchive and matches the product hash', () => {
    const bytes = readPlaycanvasGameArchive()
    expect(bytes.length).toBe(278_104)
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(PLAYCANVAS_GAME_TGZ_SHA256)
    expect(() => verifyWebGameArchive(bytes)).not.toThrow()
  })

  it('the real product passes assertWebGameRuntimeContract 1.0.0 with the engine inline', () => {
    const product = readPlaycanvasProduct()
    expect(product.identity.id).toBe(PLAYCANVAS_GAME_ID)
    expect(product.identity.version).toBe(PLAYCANVAS_VERSION)
    expect(product.gameRuntime.contractVersion).toBe('1.0.0')
    expect(product.gameRuntime.engine).toBe(PLAYCANVAS_ENGINE)
    expect(product.gameRuntime.engineVersion).toBe(PLAYCANVAS_ENGINE_VERSION)
    expect(product.gameRuntime.graphics).toBe('webgl2')
    expect(product.gameRuntime.network).toBe('none')
    expect(product.gameRuntime.offline).toBe(true)
    expect(product.gameRuntime.artifact.sha256).toBe(PLAYCANVAS_GAME_TGZ_SHA256)
    // Contract 1.0.0: engine bundled inline — no shared-runtime dependency.
    // (Contract 1.1.0 would require runtimeDependency digital.modula.runtime.playcanvas,
    // which is unpublished; see docs/gubic/publish-order.md.)
    expect(product.gameRuntime.runtimeDependency).toBeUndefined()
    expect(product.distribution.dependencies).toEqual([])
    expect(product.distribution.category).toBe('game-content')
    expect(() =>
      assertWebGameRuntimeContract(product.gameRuntime, product.distribution),
    ).not.toThrow()
  })

  it('the submission manifest validates: playcanvas, 3 achievements totalling 70 pts', () => {
    const product = readPlaycanvasProduct()
    const submission = validateGubicManifest(
      playcanvasSubmissionManifest(product.distribution.artifact.compressedSizeBytes) as never,
    )
    expect(submission.gameId).toBe(PLAYCANVAS_GAME_ID)
    expect(submission.runtime.engine).toBe('playcanvas')
    // validateGubicManifest canonicalises capabilities to sorted order.
    expect(submission.bridge.capabilities).toEqual(['achievements', 'lifecycle', 'score'])
    expect(submission.achievements.map(a => a.key)).toEqual(['first-orb', 'arena-50', 'arena-100'])
    expect(submission.achievements.reduce((sum, a) => sum + a.points, 0)).toBe(70)
  })

  it('the frontend artifact hash in the product matches the shipped frontend bytes', () => {
    // Regression: commit 9975384. The 0.3.0 bump recomputed
    // release.provenance.frontendSha256 but left frontend.artifact.sha256 at
    // its 0.2.0 value; MPS ingest compares the bytes against the artifact
    // field (MPS-FRONTEND-013) and sync publish failed.
    const product = readPlaycanvasProduct()
    expect(product.frontend.artifact.sha256).toBe(product.release.provenance.frontendSha256)
    expect(product.frontend.artifact.sha256).toBe(
      '6383b612dc3fb0f0abd4b948c72a2e5a36a6095ff2beb5c1698860b15cb1e236',
    )
  })

  it('rejects an archive whose CSP meta comes after other head content', () => {
    // The 0.2.0 build failed exactly this way (VALIDATION_FAILED): its CSP
    // meta was not first in head. The gate requires the CSP before any other
    // content (only DOCTYPE, <html>, <head> and <meta charset> may precede it).
    const lateCsp =
      `<!doctype html><html><head><meta charset="utf-8"><title>Orbit Arena 3D</title>` +
      `<meta http-equiv="Content-Security-Policy" content="${CSP}"></head>` +
      `<body><script src="./gubic-boot.js"></script></body></html>`
    const bytes = buildGameArchive({
      'index.html': Buffer.from(lateCsp),
      'gubic-boot.js': Buffer.from('window.GubicGame = Object.freeze({})'),
      'assets/index.js': Buffer.from('console.log("game")'),
    })
    expect(() => verifyWebGameArchive(bytes)).toThrow(/CSP/)
  })

  it('rejects a PlayCanvas contract that drops webgl2', () => {
    const product = readPlaycanvasProduct()
    const runtime = {...product.gameRuntime, graphics: 'webgl1'}
    expect(() => assertWebGameRuntimeContract(runtime, product.distribution)).toThrow()
  })

  it('the good-index control archive passes (the negative above is the CSP, not the builder)', () => {
    const bytes = buildGameArchive({
      'index.html': Buffer.from(goodIndex(CSP)),
      'gubic-boot.js': Buffer.from('window.GubicGame = Object.freeze({})'),
      'assets/index.js': Buffer.from('console.log("game")'),
    })
    expect(() => verifyWebGameArchive(bytes)).not.toThrow()
  })
})
