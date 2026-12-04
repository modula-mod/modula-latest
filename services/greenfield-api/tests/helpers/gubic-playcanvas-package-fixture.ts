/**
 * Slice 2 — PlayCanvas: the REAL Orbit Arena 3D 0.3.0 package as test fixtures.
 *
 * Unlike the synthetic Phaser fixture (tests/helpers/gubic-phaser-package-fixture.ts),
 * these bytes are the actual built game: the game.tgz packed from the
 * game-lab branch game/orbit-playcanvas-1.0.0-inline (head 9975384) plus the
 * committed product/frontend/module JSON that ships with it. The hashes in
 * the product file are the real ones, so the gates under test see exactly
 * what the release-sync path sees in production.
 *
 * Binary fixture: tests/fixtures/orbit-playcanvas-0.3.0.game.tgz
 * (278,104 bytes, sha256 f977a96a00f9f97e602b6e4d001c312bfd2e2f26bce39e26dd36166095642bdb).
 * It is copied from the game-lab worktree at apply time (see server-pr README);
 * it is NOT regenerated here, so a stale copy fails loudly on the sha check.
 *
 * The legacy modula.module.json fixture still carries the 0.2.0-era
 * frontend.sha256 (be4264fe...). That file is optional-package cargo: nothing
 * verifies its frontend hash. The canonical value lives in
 * modula.product.json frontend.artifact.sha256 (6383b612...), which is what
 * MPS ingest checks (MPS-FRONTEND-013). Do not "fix" the legacy value in
 * this fixture without also fixing the game-lab source.
 */
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {gzipSync} from 'node:zlib'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'

export const PLAYCANVAS_GAME_ID = 'digital.modula.orbit-playcanvas'
export const PLAYCANVAS_VERSION = '0.3.0'
export const PLAYCANVAS_ENGINE = 'playcanvas'
export const PLAYCANVAS_ENGINE_VERSION = '2.23.3'
export const PLAYCANVAS_RELEASE_TAG = 'digital.modula.orbit-playcanvas-v0.3.0'
export const PLAYCANVAS_GAME_TGZ_SHA256 =
  'f977a96a00f9f97e602b6e4d001c312bfd2e2f26bce39e26dd36166095642bdb'
export const PLAYCANVAS_FRONTEND_SHA256 =
  '6383b612dc3fb0f0abd4b948c72a2e5a36a6095ff2beb5c1698860b15cb1e236'
export const PLAYCANVAS_SOURCE_COMMIT = '08cc7115ee9bf4ee1a2349b202f92e07261b0fc3'

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '../fixtures')

export function playcanvasFixturePath(name: string): string {
  return join(fixturesDir, name)
}

export function readPlaycanvasGameArchive(): Buffer {
  const bytes = readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.game.tgz'))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== PLAYCANVAS_GAME_TGZ_SHA256) {
    throw new Error(
      `PlayCanvas fixture game.tgz is stale: sha256 ${sha256} !== ${PLAYCANVAS_GAME_TGZ_SHA256}. ` +
        'Re-copy tests/fixtures/orbit-playcanvas-0.3.0.game.tgz from the game-lab worktree.',
    )
  }
  return bytes
}

export function readPlaycanvasProduct(): Record<string, any> {
  return JSON.parse(
    readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.product.json'), 'utf8'),
  ) as Record<string, any>
}

export function readPlaycanvasFrontend(): Buffer {
  const bytes = readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.frontend.json'))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== PLAYCANVAS_FRONTEND_SHA256) {
    throw new Error(`PlayCanvas fixture frontend is stale: sha256 ${sha256} !== ${PLAYCANVAS_FRONTEND_SHA256}`)
  }
  return bytes
}

export function readPlaycanvasModuleJson(): Record<string, any> {
  return JSON.parse(
    readFileSync(playcanvasFixturePath('orbit-playcanvas-0.3.0.module.json'), 'utf8'),
  ) as Record<string, any>
}

/** The Gubic submission manifest for Orbit Arena 3D 0.3.0 (gubic.game.json payload shape). */
export function playcanvasSubmissionManifest(packageSizeBytes: number): Record<string, unknown> {
  return {
    schema: 'modula.gubic.game.v1',
    gameId: PLAYCANVAS_GAME_ID,
    version: PLAYCANVAS_VERSION,
    title: 'Orbit Arena 3D',
    summary: 'Collect orbs, dodge obstacles, beat the 60-second round in a PlayCanvas 3D arena.',
    genre: 'Arcade',
    categories: ['arcade', '3d'],
    runtime: {engine: PLAYCANVAS_ENGINE, engineVersion: PLAYCANVAS_ENGINE_VERSION, entry: 'index.html', orientation: 'any'},
    bridge: {version: 1, capabilities: ['lifecycle', 'score', 'achievements']},
    network: 'none',
    multiplayer: null,
    achievements: [
      {key: 'first-orb', title: 'First orb', description: 'Collect your first orb.', points: 10, hidden: false},
      {key: 'arena-50', title: 'Arena 50', description: 'Score 50 points in one round.', points: 20, hidden: false},
      {key: 'arena-100', title: 'Arena 100', description: 'Score 100 points in one round.', points: 40, hidden: false},
    ],
    ageRating: '4+',
    monetisation: 'free',
    userGeneratedContent: false,
    packageSizeBytes,
  }
}

/** Minimal ustar+gzip builder for negative-case archives (mirrors the proof harness). */
export function buildGameArchive(members: Record<string, Buffer>): Buffer {
  const tarEntry = (path: string, bytes: Buffer): Buffer => {
    const header = Buffer.alloc(512)
    header.write(path, 0, 100, 'utf8')
    header.write('0000644\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(`${bytes.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.write('        ', 148)
    header.write('0', 156)
    header.write('ustar\0', 257)
    header.write('00', 263)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    return Buffer.concat([header, bytes, Buffer.alloc(Math.ceil(bytes.length / 512) * 512 - bytes.length)])
  }
  const inventory = Object.fromEntries(
    Object.entries(members).map(([path, bytes]) => [
      path,
      // Plain sha256 hex strings — the exact format verifyWebGameArchive
      // compares against (see github-release-sync-service.ts), and the
      // format the real game.files.json uses. NOT {sha256, size} objects.
      createHash('sha256').update(bytes).digest('hex'),
    ]),
  )
  const withInventory = {
    ...members,
    'game.files.json': Buffer.from(
      JSON.stringify({schema: 'modula.game-files.1', files: inventory}, null, 2) + '\n',
    ),
  }
  return gzipSync(
    Buffer.concat([
      ...Object.entries(withInventory).map(([path, bytes]) => tarEntry(path, bytes)),
      Buffer.alloc(1024),
    ]),
  )
}
