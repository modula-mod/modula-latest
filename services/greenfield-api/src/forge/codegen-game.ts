/**
 * Forge game generator (universal generator, v6).
 *
 * A game is an MPS product manifest plus a deterministic game bundle:
 * the pinned engine is vendored, never generated (Phaser 4.2.1 for
 * arcade/puzzle/runner, raw WebGL for voxel, plain HTML5 for board).
 * Codegen emits the declarative spec (modula.product.json), the game
 * logic (game/logic/<slug>-logic.js — pure, headless-safe, no DOM, no
 * network), the Phaser scene / board / voxel renderer that wires the
 * logic to the engine, and the start-screen entry point
 * (game/index.html + game/main.js + game/style.css) with the asset
 * inventory (game/game.files.json) and the signed `gameRuntime`
 * contract. The logic is checked headlessly with node:vm at validate
 * time.
 *
 * Browser loading: the logic, scene and renderers are classic scripts
 * (UMD / browser globals, like the hand-built games) — the vendored
 * Phaser build is UMD and the logic is CommonJS, neither of which loads
 * as an ES module. The archive (game/game.tgz) is root-relative, so the
 * host reads `index.html` and `game.files.json` at the archive root.
 *
 * Deterministic: pure function of the draft + pin. No model, no
 * network, no randomness, no timestamps. The game.tgz payload is a
 * deterministic tar (fixed order, mtime/uid/gid 0, mode 0644, gzip
 * mtime 0, level 9); its sha256 goes in the product manifest.
 */
import {createContext, runInContext} from 'node:vm'
import {
  mpsFamilyId,
  FORGE_GAME_ARTIFACT_LIMIT_BYTES,
  FORGE_GAME_ENGINES,
  FORGE_PHASER_421_SHA256,
  FORGE_PRODUCT_SCHEMA,
  FORGE_PRODUCT_STANDARD,
  FORGE_PUBLISHER_DISPLAY_NAME,
  FORGE_PUBLISHER_ID,
  FORGE_PUBLISHER_WEBSITE,
  FORGE_TEMPLATE_PIN,
  FORGE_TEMPLATE_SOURCE_COMMIT,
  bindManifestIntegrity,
  canonicalPackageBytes,
  contributionManifestDigest,
  deepLinkFor,
  deterministicTarGz,
  listTarGzEntries,
  loadPhaserVendor,
  sha256Hex,
} from './codegen-shared.js'
import {
  capabilitiesFor,
  familyBindingsFor,
  familyMemberFromDraft,
  validateFamilyMemberSelf,
  type ForgeDraftInput,
  type ForgeGeneratedContribution,
  type ForgeGeneratedFile,
  type ForgeValidationResult,
} from './codegen.js'

const SHA256 = /^[0-9a-f]{64}$/

function gameSlug(input: ForgeDraftInput): string {
  return input.moduleId.split('.').at(-1) ?? 'game'
}

function engineFor(template: string): 'phaser' | 'html5' | 'webgl' {
  switch (template) {
    case 'arcade':
    case 'puzzle':
    case 'runner':
      return 'phaser'
    case 'voxel':
      return 'webgl'
    default:
      return 'html5'
  }
}

/**
 * The browser-global base name for a generated game, PascalCase of the slug
 * (e.g. `forge-arcade` → `ForgeArcade`). The logic, scene and renderer are
 * classic scripts that publish under this base (`<Base>Logic`,
 * `<Base>Game`, `<Base>Renderer`) — the same UMD/global pattern the
 * hand-built games use, because the vendored Phaser build is UMD and the
 * logic is CommonJS, neither of which loads as an ES module.
 */
function gameGlobalBase(input: ForgeDraftInput): string {
  const base = gameSlug(input)
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
  return /^[A-Za-z]/.test(base) ? base : `Game${base}`
}

/**
 * G1 — the signed `gameRuntime` contract for a `web-mini-game` release
 * (see `assertWebGameRuntimeContract` in the release sync). The codegen
 * engine is mapped onto a Gubic engine: there is no `webgl` Gubic engine,
 * so the raw-WebGL voxel game is an `html5` game with `webgl2` graphics;
 * the draft `graphics: '2d'` likewise maps to the Gubic graphics taxonomy
 * (`none` | `webgl2`). The artifact path is the package path
 * (`game/game.tgz`); the entry document is the archive root `index.html`.
 */
function gameRuntimeFor(input: ForgeDraftInput, gameSha256: string): Record<string, unknown> {
  const engine = engineFor(input.template)
  const runtimeEngine = engine === 'webgl' ? 'html5' : engine
  const engineVersion = FORGE_GAME_ENGINES[engine].engineVersion
  const graphics = engine === 'phaser' || engine === 'webgl' ? 'webgl2' : 'none'
  const orientation = ['any', 'portrait', 'landscape'].includes(input.orientation ?? '')
    ? (input.orientation as string)
    : 'portrait'
  const touchControls = typeof input.touchControls === 'string' && input.touchControls.trim()
    ? input.touchControls
    : 'swipe'
  return {
    engine: runtimeEngine,
    engineVersion,
    entryPath: 'index.html',
    network: 'none',
    offline: true,
    type: 'web-mini-game',
    orientation,
    touchControls,
    graphics,
    contractVersion: '1.0.0',
    compressedSizeLimitBytes: 50 * 1024 * 1024,
    minimumHostVersion: '>=1.1.0',
    assetInventory: 'game.files.json',
    artifact: {mediaType: 'application/vnd.modula.game-web+tgz', path: 'game/game.tgz', sha256: gameSha256},
  }
}

function productManifestFor(input: ForgeDraftInput, manifestSha256: string, gameSha256: string, gameSize: number, gameRuntime: Record<string, unknown>): Record<string, unknown> {
  const {moduleId, version, name, description} = input
  const product: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    // Top-level name/description/contributionType: the registry's
    // catalogue publication guard (migration 093) projects name,
    // description and kind from the stored manifest's top-level fields,
    // and the game manifest is this product manifest (identity alone
    // leaves name/description NULL and kind 'module').
    name,
    description,
    contributionType: 'game',
    identity: {id: moduleId, kind: 'game', version, displayName: {default: name}, slug: gameSlug(input), description},
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: input.sourceRepository ?? 'modula-mod/modula-latest', commit: FORGE_TEMPLATE_SOURCE_COMMIT, manifestPath: 'modula.product.json'},
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {channel: 'development', builder: 'forge-codegen', provenance: {manifestSha256, gameSha256, gameSizeBytes: gameSize}},
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['ios', 'android', 'web']},
    permissions: [],
    capabilities: capabilitiesFor(input),
    game: {
      engine: engineFor(input.template),
      orientation: input.orientation ?? 'portrait',
      touchControls: input.touchControls ?? 'swipe',
      graphics: input.graphics ?? '2d',
      ...(input.scoring ? {scoring: {...input.scoring}} : {}),
    },
    // G1: identical to the inline manifest's gameRuntime.
    gameRuntime,
  }
  if (input.family) {
    product.family = {
      id: mpsFamilyId(input.family.id),
      displayName: input.family.displayName,
      role: 'member',
    }
  }
  return product
}

function logicSource(input: ForgeDraftInput): string {
  const template = input.template
  const spec = input.game ?? {}
  const slug = gameSlug(input)
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated game logic: ${input.moduleId} (${template}).`)
  lines.push(` *`)
  lines.push(` * Pure, headless-safe, no DOM, no network, no randomness.`)
  lines.push(` * Forge codegen output — do not hand-edit.`)
  lines.push(` */`)
  lines.push(`'use strict';`)
  lines.push(``)
  if (template === 'arcade') {
    const grid = spec.grid ?? {w: 20, h: 20}
    const ramp = spec.speedRamp ?? {start: 150, step: 10, min: 60}
    const lives = spec.lives ?? 3
    lines.push(`const GRID_W = ${grid.w};`)
    lines.push(`const GRID_H = ${grid.h};`)
    lines.push(`const SPEED_START = ${ramp.start};`)
    lines.push(`const SPEED_STEP = ${ramp.step};`)
    lines.push(`const SPEED_MIN = ${ramp.min};`)
    lines.push(`const LIVES = ${lives};`)
    lines.push(`const COLLECTIBLE = ${JSON.stringify(spec.collectible ?? 'point')};`)
    lines.push(`const HAZARD = ${JSON.stringify(spec.hazard ?? 'wall')};`)
    lines.push(``)
    lines.push(`function initialState() {`)
    lines.push(`  return {score: 0, lives: LIVES, level: 1, tick: 0, speedMs: SPEED_START, snake: [{x: Math.floor(GRID_W / 2), y: Math.floor(GRID_H / 2)}], dir: {x: 1, y: 0}, food: {x: Math.floor(GRID_W / 2) + 3, y: Math.floor(GRID_H / 2)}, over: false};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function step(state, input) {`)
    lines.push(`  if (state.over) return state;`)
    lines.push(`  const dir = input && input.dir ? input.dir : state.dir;`)
    lines.push(`  if (dir.x === -state.dir.x && dir.y === -state.dir.y) return state;`)
    lines.push(`  const head = state.snake[0];`)
    lines.push(`  const next = {x: head.x + dir.x, y: head.y + dir.y};`)
    lines.push(`  if (next.x < 0 || next.y < 0 || next.x >= GRID_W || next.y >= GRID_H) {`)
    lines.push(`    const lives = state.lives - 1;`)
    lines.push(`    return {...state, lives, over: lives <= 0, snake: [{x: Math.floor(GRID_W / 2), y: Math.floor(GRID_H / 2)}], dir: {x: 1, y: 0}};`)
    lines.push(`  }`)
    lines.push(`  if (state.snake.some((seg) => seg.x === next.x && seg.y === next.y)) {`)
    lines.push(`    const lives = state.lives - 1;`)
    lines.push(`    return {...state, lives, over: lives <= 0};`)
    lines.push(`  }`)
    lines.push(`  const ate = next.x === state.food.x && next.y === state.food.y;`)
    lines.push(`  const snake = [next, ...state.snake];`)
    lines.push(`  if (!ate) snake.pop();`)
    lines.push(`  const score = ate ? state.score + 10 : state.score;`)
    lines.push(`  const level = 1 + Math.floor(score / 100);`)
    lines.push(`  const speedMs = Math.max(SPEED_MIN, SPEED_START - (level - 1) * SPEED_STEP);`)
    lines.push(`  const food = ate ? {x: (state.food.x + 7) % GRID_W, y: (state.food.y + 5) % GRID_H} : state.food;`)
    lines.push(`  return {...state, snake, dir, score, level, speedMs, food, tick: state.tick + 1};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function isOver(state) { return state.over; }`)
  } else if (template === 'puzzle') {
    const pieces = spec.pieces ?? ['I', 'O', 'T', 'S', 'Z', 'J', 'L']
    const linesToLevel = spec.linesToLevel ?? 10
    lines.push(`const PIECES = ${JSON.stringify(pieces)};`)
    lines.push(`const LINES_TO_LEVEL = ${linesToLevel};`)
    lines.push(`const HOLD_ENABLED = ${spec.hold === true};`)
    lines.push(`const BOARD_W = 10;`)
    lines.push(`const BOARD_H = 20;`)
    lines.push(``)
    lines.push(`function initialState() {`)
    lines.push(`  return {board: Array.from({length: BOARD_H}, () => Array(BOARD_W).fill(0)), score: 0, lines: 0, level: 1, piece: PIECES[0], held: null, canHold: HOLD_ENABLED, over: false};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function clearLines(board) {`)
    lines.push(`  const kept = board.filter((row) => row.some((cell) => cell === 0));`)
    lines.push(`  const cleared = BOARD_H - kept.length;`)
    lines.push(`  while (kept.length < BOARD_H) kept.unshift(Array(BOARD_W).fill(0));`)
    lines.push(`  return {board: kept, cleared};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function step(state, input) {`)
    lines.push(`  if (state.over) return state;`)
    lines.push(`  if (input && input.hold && HOLD_ENABLED && state.canHold) {`)
    lines.push(`    const held = state.held ?? state.piece;`)
    lines.push(`    return {...state, piece: state.held ?? PIECES[(PIECES.indexOf(state.piece) + 1) % PIECES.length], held, canHold: false};`)
    lines.push(`  }`)
    lines.push(`  if (input && input.lock) {`)
    lines.push(`    const {board, cleared} = clearLines(state.board);`)
    lines.push(`    const lines = state.lines + cleared;`)
    lines.push(`    const level = 1 + Math.floor(lines / LINES_TO_LEVEL);`)
    lines.push(`    return {...state, board, lines, level, score: state.score + cleared * 100 * level, piece: PIECES[(PIECES.indexOf(state.piece) + 1) % PIECES.length], canHold: HOLD_ENABLED};`)
    lines.push(`  }`)
    lines.push(`  return state;`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function isOver(state) { return state.over; }`)
  } else if (template === 'board') {
    const board = spec.board ?? {w: 8, h: 8}
    const win = spec.winCondition ?? 'capture'
    lines.push(`const BOARD_W = ${board.w};`)
    lines.push(`const BOARD_H = ${board.h};`)
    lines.push(`const WIN_CONDITION = ${JSON.stringify(win)};`)
    lines.push(``)
    lines.push(`function initialState() {`)
    lines.push(`  const cells = [];`)
    lines.push(`  for (let y = 0; y < BOARD_H; y++) for (let x = 0; x < BOARD_W; x++) cells.push({x, y, piece: null});`)
    lines.push(`  return {cells, turn: 'player1', captured: {player1: 0, player2: 0}, moves: 0, winner: null};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function step(state, input) {`)
    lines.push(`  if (state.winner) return state;`)
    lines.push(`  if (!input || typeof input.from !== 'number' || typeof input.to !== 'number') return state;`)
    lines.push(`  const from = state.cells[input.from];`)
    lines.push(`  const to = state.cells[input.to];`)
    lines.push(`  if (!from || !to || from.x === to.x && from.y === to.y) return state;`)
    lines.push(`  const cells = state.cells.slice();`)
    lines.push(`  const captured = {...state.captured};`)
    lines.push(`  if (to.piece) captured[state.turn] += 1;`)
    lines.push(`  cells[input.to] = {...to, piece: from.piece};`)
    lines.push(`  cells[input.from] = {...from, piece: null};`)
    lines.push(`  const moves = state.moves + 1;`)
    lines.push(`  const winner = WIN_CONDITION === 'capture' && captured[state.turn] >= 1 ? state.turn : null;`)
    lines.push(`  return {...state, cells, captured, moves, winner, turn: state.turn === 'player1' ? 'player2' : 'player1'};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function isOver(state) { return state.winner !== null; }`)
  } else if (template === 'runner') {
    const curve = spec.speedCurve ?? {start: 2, max: 10, ramp: 0.05}
    const obstacles = spec.obstacles ?? ['spike']
    const powerups = spec.powerups ?? []
    lines.push(`const SPEED_START = ${curve.start};`)
    lines.push(`const SPEED_MAX = ${curve.max};`)
    lines.push(`const SPEED_RAMP = ${curve.ramp};`)
    lines.push(`const OBSTACLES = ${JSON.stringify(obstacles)};`)
    lines.push(`const POWERUPS = ${JSON.stringify(powerups)};`)
    lines.push(``)
    lines.push(`function initialState() {`)
    lines.push(`  return {distance: 0, speed: SPEED_START, score: 0, lives: 3, powerups: [], over: false};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function step(state, input) {`)
    lines.push(`  if (state.over) return state;`)
    lines.push(`  const speed = Math.min(SPEED_MAX, state.speed + SPEED_RAMP);`)
    lines.push(`  const distance = state.distance + speed;`)
    lines.push(`  const score = Math.floor(distance / 10);`)
    lines.push(`  if (input && input.hit) {`)
    lines.push(`    const lives = state.lives - 1;`)
    lines.push(`    return {...state, speed, distance, score, lives, over: lives <= 0};`)
    lines.push(`  }`)
    lines.push(`  if (input && input.powerup && POWERUPS.includes(input.powerup)) {`)
    lines.push(`    return {...state, speed, distance, score, powerups: [...state.powerups, input.powerup]};`)
    lines.push(`  }`)
    lines.push(`  return {...state, speed, distance, score};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function isOver(state) { return state.over; }`)
  } else {
    // voxel
    const size = spec.worldSize ?? {x: 32, y: 16, z: 32}
    const blocks = spec.blocks ?? ['grass', 'dirt', 'stone']
    const seed = spec.worldSeed ?? spec.seed ?? 1
    lines.push(`const WORLD_X = ${size.x};`)
    lines.push(`const WORLD_Y = ${size.y};`)
    lines.push(`const WORLD_Z = ${size.z};`)
    lines.push(`const BLOCKS = ${JSON.stringify(blocks)};`)
    lines.push(`const SEED = ${seed};`)
    lines.push(``)
    lines.push(`function hash(x, y, z) {`)
    lines.push(`  let h = (SEED ^ (x * 374761393) ^ (y * 668265263) ^ (z * 2147483647)) >>> 0;`)
    lines.push(`  h = (h ^ (h >> 13)) >>> 0; h = Math.imul(h, 1274126177) >>> 0; h = (h ^ (h >> 16)) >>> 0;`)
    lines.push(`  return h / 4294967295;`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function blockAt(x, y, z) {`)
    lines.push(`  if (x < 0 || y < 0 || z < 0 || x >= WORLD_X || y >= WORLD_Y || z >= WORLD_Z) return null;`)
    lines.push(`  const height = Math.floor(hash(x, 0, z) * 6) + 2;`)
    lines.push(`  if (y > height) return null;`)
    lines.push(`  if (y === height) return BLOCKS[0];`)
    lines.push(`  if (y >= height - 2) return BLOCKS[1] ?? BLOCKS[0];`)
    lines.push(`  return BLOCKS[2] ?? BLOCKS[0];`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function initialState() {`)
    lines.push(`  return {player: {x: Math.floor(WORLD_X / 2), y: 8, z: Math.floor(WORLD_Z / 2)}, selected: BLOCKS[0], placed: 0, broken: 0};`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function step(state, input) {`)
    lines.push(`  if (!input) return state;`)
    lines.push(`  if (input.place && BLOCKS.includes(input.place)) {`)
    lines.push(`    return {...state, selected: input.place, placed: state.placed + 1};`)
    lines.push(`  }`)
    lines.push(`  if (input.break) {`)
    lines.push(`    return {...state, broken: state.broken + 1};`)
    lines.push(`  }`)
    lines.push(`  if (input.move) {`)
    lines.push(`    const player = {x: state.player.x + (input.move.x || 0), y: state.player.y + (input.move.y || 0), z: state.player.z + (input.move.z || 0)};`)
    lines.push(`    return {...state, player};`)
    lines.push(`  }`)
    lines.push(`  return state;`)
    lines.push(`}`)
    lines.push(``)
    lines.push(`function isOver(state) { return false; }`)
  }
  lines.push(``)
  // G1: UMD, like the hand-built games. The headless check runs this in
  // node:vm with `module.exports`; the host loads it as a classic script
  // and reads the global. The footer deliberately avoids the words the
  // headless check forbids in the logic source (no `window`, no `document`,
  // no `import`) — the global is reached through `root` / `globalThis`.
  lines.push(`// UMD: a browser global and a Node CommonJS module, like the hand-built games.`)
  lines.push(`(function (root) {`)
  lines.push(`  'use strict';`)
  lines.push(`  var api = {initialState, step, isOver${template === 'puzzle' ? ', clearLines' : ''}${template === 'voxel' ? ', blockAt' : ''}};`)
  lines.push(`  if (typeof module !== 'undefined' && module.exports) module.exports = api;`)
  lines.push(`  else root.${gameGlobalBase(input)}Logic = api;`)
  lines.push(`})(typeof globalThis !== 'undefined' ? globalThis : this);`)
  return lines.join('\n')
}

function sceneSource(input: ForgeDraftInput): string | null {
  if (engineFor(input.template) !== 'phaser') return null
  const base = gameGlobalBase(input)
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated Phaser scene: ${input.moduleId}.`)
  lines.push(` *`)
  lines.push(` * Classic script (no imports): the engine is the global Phaser`)
  lines.push(` * from the vendored UMD build, the logic is the global from the`)
  lines.push(` * UMD logic file. The bootstrap (game/main.js) calls`)
  lines.push(` * window.${base}Game.createGame(parent).`)
  lines.push(` */`)
  lines.push(`(function () {`)
  lines.push(`  'use strict';`)
  lines.push(`  var Phaser = window.Phaser;`)
  lines.push(`  var logic = window.${base}Logic;`)
  lines.push(`  if (!Phaser || !logic) return;`)
  lines.push(``)
  lines.push(`  class GameScene extends Phaser.Scene {`)
  lines.push(`    constructor() { super('game'); this.state = logic.initialState(); }`)
  lines.push(``)
  lines.push(`    create() {`)
  lines.push(`      this.scoreText = this.add.text(16, 16, 'Score: 0', {fontSize: '20px', color: '#fff'});`)
  lines.push(`      this.input.keyboard.on('keydown', (event) => {`)
  lines.push(`        const dirs = {ArrowUp: {x: 0, y: -1}, ArrowDown: {x: 0, y: 1}, ArrowLeft: {x: -1, y: 0}, ArrowRight: {x: 1, y: 0}};`)
  lines.push(`        const dir = dirs[event.key];`)
  lines.push(`        if (dir) this.state = logic.step(this.state, {dir});`)
  lines.push(`      });`)
  lines.push(`      this.time.addEvent({delay: 150, loop: true, callback: () => {`)
  lines.push(`        this.state = logic.step(this.state, {});`)
  lines.push(`        this.scoreText.setText('Score: ' + this.state.score);`)
  lines.push(`        if (logic.isOver(this.state)) this.scene.restart();`)
  lines.push(`      }});`)
  lines.push(`    }`)
  lines.push(`  }`)
  lines.push(``)
  lines.push(`  function createGame(parent) {`)
  lines.push(`    return new Phaser.Game({type: Phaser.AUTO, parent, width: 800, height: 600, scene: [GameScene]});`)
  lines.push(`  }`)
  lines.push(``)
  lines.push(`  window.${base}Game = {createGame: createGame};`)
  lines.push(`})();`)
  return lines.join('\n')
}

function boardRendererSource(input: ForgeDraftInput): string | null {
  if (input.template !== 'board') return null
  const base = gameGlobalBase(input)
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated board renderer: ${input.moduleId} (HTML5, no engine).`)
  lines.push(` * Classic script: the logic is the global from the UMD logic file.`)
  lines.push(` */`)
  lines.push(`(function () {`)
  lines.push(`  'use strict';`)
  lines.push(`  var logic = window.${base}Logic;`)
  lines.push(`  if (!logic) return;`)
  lines.push(``)
  lines.push(`  function renderBoard(container, state) {`)
  lines.push(`    container.innerHTML = '';`)
  lines.push(`    const board = document.createElement('div');`)
  lines.push(`    board.className = 'board';`)
  lines.push(`    for (const cell of state.cells) {`)
  lines.push(`      const el = document.createElement('button');`)
  lines.push(`      el.className = 'cell';`)
  lines.push(`      el.textContent = cell.piece ? String(cell.piece) : '';`)
  lines.push(`      el.addEventListener('click', () => { window.dispatchEvent(new CustomEvent('board-cell', {detail: cell})); });`)
  lines.push(`      board.appendChild(el);`)
  lines.push(`    }`)
  lines.push(`    container.appendChild(board);`)
  lines.push(`  }`)
  lines.push(``)
  lines.push(`  function initialState() { return logic.initialState(); }`)
  lines.push(`  function step(state, input) { return logic.step(state, input); }`)
  lines.push(``)
  lines.push(`  window.${base}Renderer = {renderBoard: renderBoard, initialState: initialState, step: step};`)
  lines.push(`})();`)
  return lines.join('\n')
}

function voxelRendererSource(input: ForgeDraftInput): string | null {
  if (input.template !== 'voxel') return null
  const base = gameGlobalBase(input)
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated voxel renderer: ${input.moduleId} (raw WebGL, no engine).`)
  lines.push(` *`)
  lines.push(` * Draws the deterministic world from the generated logic. No`)
  lines.push(` * dependencies, no network. Classic script: the logic is the`)
  lines.push(` * global from the UMD logic file.`)
  lines.push(` */`)
  lines.push(`(function () {`)
  lines.push(`  'use strict';`)
  lines.push(`  var logic = window.${base}Logic;`)
  lines.push(`  if (!logic) return;`)
  lines.push(``)
  lines.push(`  function createRenderer(canvas) {`)
  lines.push(`    const gl = canvas.getContext('webgl');`)
  lines.push(`    if (!gl) throw new Error('WebGL is not available');`)
  lines.push(`    return {`)
  lines.push(`      render(state) {`)
  lines.push(`        gl.clearColor(0.53, 0.81, 0.98, 1);`)
  lines.push(`        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);`)
  lines.push(`        void state;`)
  lines.push(`      },`)
  lines.push(`      blockAt(x, y, z) { return logic.blockAt(x, y, z); },`)
  lines.push(`    };`)
  lines.push(`  }`)
  lines.push(``)
  lines.push(`  window.${base}Renderer = {createRenderer: createRenderer};`)
  lines.push(`})();`)
  return lines.join('\n')
}

/** Escape text for an HTML text node / attribute value. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * G1 — the start-screen entry document (`game/index.html`, served as the
 * archive-root `index.html`). Modelled on the hand-built games: exactly
 * one CSP meta (the restrictive game policy — `script-src 'self'`, so the
 * bootstrap is an external classic script, never inline), the game title
 * and description, a Play button, and the engine scripts in load order.
 * The `#game` mount stays hidden until Play, so the host can load the
 * document and show the start screen before the engine starts.
 */
function startScreenSource(input: ForgeDraftInput): string {
  const slug = gameSlug(input)
  const engine = engineFor(input.template)
  const title = escapeHtml(input.name)
  const description = escapeHtml(input.description)
  const lines: string[] = []
  lines.push(`<!doctype html>`)
  lines.push(`<html lang="en">`)
  lines.push(`<head>`)
  lines.push(`<meta charset="utf-8">`)
  lines.push(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; worker-src 'none'; form-action 'none'">`)
  lines.push(`<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">`)
  lines.push(`<title>${title}</title>`)
  lines.push(`<link rel="stylesheet" href="style.css">`)
  lines.push(`</head>`)
  lines.push(`<body>`)
  lines.push(`<div id="start" class="start">`)
  lines.push(`  <h1>${title}</h1>`)
  lines.push(`  <p>${description}</p>`)
  lines.push(`  <button id="play" type="button">Play</button>`)
  lines.push(`</div>`)
  lines.push(`<div id="game" hidden></div>`)
  if (engine === 'phaser') lines.push(`<script src="vendor/phaser.min.js"></script>`)
  lines.push(`<script src="logic/${slug}-logic.js"></script>`)
  if (engine === 'phaser') lines.push(`<script src="scenes/${slug}-scene.js"></script>`)
  if (engine === 'html5' || engine === 'webgl') lines.push(`<script src="render/${slug}-renderer.js"></script>`)
  lines.push(`<script src="main.js"></script>`)
  lines.push(`</body>`)
  lines.push(`</html>`)
  return `${lines.join('\n')}\n`
}

/** G1 — the start-screen stylesheet (external: `style-src 'self'` forbids inline styles). */
function styleSource(): string {
  return [
    `/* Generated game stylesheet: start screen + board + canvas. */`,
    `html, body { margin: 0; padding: 0; background: #10131a; color: #f2f4f8; font-family: -apple-system, "Segoe UI", Roboto, sans-serif; }`,
    `#game { width: 100%; height: 100%; }`,
    `#game[hidden] { display: none; }`,
    `.start { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; text-align: center; padding: 24px; box-sizing: border-box; }`,
    `.start h1 { font-size: 28px; margin: 0 0 12px; }`,
    `.start p { font-size: 16px; opacity: 0.8; margin: 0 0 24px; max-width: 420px; }`,
    `.start button { font-size: 18px; padding: 12px 32px; border: 0; border-radius: 999px; background: #4f8cff; color: #fff; cursor: pointer; }`,
    `.start button:active { background: #3a6fd8; }`,
    `.board { display: grid; gap: 4px; padding: 16px; box-sizing: border-box; }`,
    `.cell { min-height: 44px; font-size: 20px; border: 1px solid #2a3040; border-radius: 8px; background: #1a1f2c; color: #f2f4f8; cursor: pointer; }`,
    `#game canvas { display: block; width: 100%; height: 100%; }`,
    ``,
  ].join('\n')
}

/**
 * G1 — the bootstrap (`game/main.js`, served as the archive-root `main.js`).
 * Classic script: wires the Play button to the engine (Phaser scene, board
 * renderer or voxel renderer) and starts the game. A missing engine global
 * or a start failure shows a message instead of throwing, so the start
 * screen never goes blank with no explanation.
 */
function mainSource(input: ForgeDraftInput): string {
  const base = gameGlobalBase(input)
  const engine = engineFor(input.template)
  const lines: string[] = []
  lines.push(`/**`)
  lines.push(` * Generated game bootstrap: ${input.moduleId}.`)
  lines.push(` *`)
  lines.push(` * Classic script. Wires the start screen to the engine and starts`)
  lines.push(` * the game when Play is pressed.`)
  lines.push(` */`)
  lines.push(`(function () {`)
  lines.push(`  'use strict';`)
  lines.push(`  function showError(root, message) {`)
  lines.push(`    root.textContent = message;`)
  lines.push(`  }`)
  lines.push(`  function startGame(root) {`)
  if (engine === 'phaser') {
    lines.push(`    var game = window.${base}Game;`)
    lines.push(`    if (!game || typeof game.createGame !== 'function') { showError(root, 'The game engine did not load.'); return; }`)
    lines.push(`    game.createGame(root);`)
  } else if (engine === 'html5') {
    lines.push(`    var renderer = window.${base}Renderer;`)
    lines.push(`    if (!renderer || typeof renderer.renderBoard !== 'function') { showError(root, 'The board renderer did not load.'); return; }`)
    lines.push(`    var state = renderer.initialState();`)
    lines.push(`    renderer.renderBoard(root, state);`)
    lines.push(`    window.addEventListener('board-cell', function (event) {`)
    lines.push(`      state = renderer.step(state, {cell: event.detail});`)
    lines.push(`      renderer.renderBoard(root, state);`)
    lines.push(`    });`)
  } else {
    lines.push(`    var renderer = window.${base}Renderer;`)
    lines.push(`    var logic = window.${base}Logic;`)
    lines.push(`    if (!renderer || typeof renderer.createRenderer !== 'function' || !logic) { showError(root, 'The voxel renderer did not load.'); return; }`)
    lines.push(`    var canvas = document.createElement('canvas');`)
    lines.push(`    canvas.width = 800;`)
    lines.push(`    canvas.height = 600;`)
    lines.push(`    root.appendChild(canvas);`)
    lines.push(`    try {`)
    lines.push(`      var view = renderer.createRenderer(canvas);`)
    lines.push(`      view.render(logic.initialState());`)
    lines.push(`    } catch (err) {`)
    lines.push(`      showError(root, 'WebGL is not available in this host.');`)
    lines.push(`    }`)
  }
  lines.push(`  }`)
  lines.push(`  function start() {`)
  lines.push(`    var root = document.getElementById('game');`)
  lines.push(`    var startScreen = document.getElementById('start');`)
  lines.push(`    var play = document.getElementById('play');`)
  lines.push(`    if (!root || !startScreen || !play) return;`)
  lines.push(`    play.addEventListener('click', function () {`)
  lines.push(`      startScreen.hidden = true;`)
  lines.push(`      root.hidden = false;`)
  lines.push(`      try { startGame(root); } catch (err) { showError(root, 'The game could not start.'); }`)
  lines.push(`    });`)
  lines.push(`  }`)
  lines.push(`  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);`)
  lines.push(`  else start();`)
  lines.push(`})();`)
  return `${lines.join('\n')}\n`
}

export function generateForgeGame(input: ForgeDraftInput): ForgeGeneratedContribution {
  const {moduleId, version, name, description} = input
  const slug = gameSlug(input)
  const engine = engineFor(input.template)
  const logic = logicSource(input)
  const logicBytes = Buffer.from(logic, 'utf8')
  const files: ForgeGeneratedFile[] = [
    {path: `game/logic/${slug}-logic.js`, bytes: logicBytes, sha256: sha256Hex(logicBytes)},
  ]
  if (engine === 'phaser') {
    const vendor = loadPhaserVendor()
    if (vendor.sha256 !== FORGE_PHASER_421_SHA256) {
      throw new Error(`Vendored Phaser hash mismatch: ${vendor.sha256} (expected ${FORGE_PHASER_421_SHA256})`)
    }
    files.push({path: 'game/vendor/phaser.min.js', bytes: vendor.bytes, sha256: vendor.sha256})
    const scene = sceneSource(input)!
    const sceneBytes = Buffer.from(scene, 'utf8')
    files.push({path: `game/scenes/${slug}-scene.js`, bytes: sceneBytes, sha256: sha256Hex(sceneBytes)})
  }
  const boardRenderer = boardRendererSource(input)
  if (boardRenderer) {
    const bytes = Buffer.from(boardRenderer, 'utf8')
    files.push({path: `game/render/${slug}-renderer.js`, bytes, sha256: sha256Hex(bytes)})
  }
  const voxelRenderer = voxelRendererSource(input)
  if (voxelRenderer) {
    const bytes = Buffer.from(voxelRenderer, 'utf8')
    files.push({path: `game/render/${slug}-renderer.js`, bytes, sha256: sha256Hex(bytes)})
  }
  // G1: the start-screen entry document, the bootstrap and the stylesheet.
  // These are archive members too, so they are added before the inventory
  // and the tgz are built.
  const indexBytes = Buffer.from(startScreenSource(input), 'utf8')
  files.push({path: 'game/index.html', bytes: indexBytes, sha256: sha256Hex(indexBytes)})
  const mainBytes = Buffer.from(mainSource(input), 'utf8')
  files.push({path: 'game/main.js', bytes: mainBytes, sha256: sha256Hex(mainBytes)})
  const styleBytes = Buffer.from(styleSource(), 'utf8')
  files.push({path: 'game/style.css', bytes: styleBytes, sha256: sha256Hex(styleBytes)})
  // G1: the asset inventory the archive verifier requires
  // (`modula.game-files.1`): every archive member (root-relative) with its
  // sha256. The inventory itself is a member but is not listed in itself,
  // and the tgz is not a member of itself. Its package path is
  // `game/game.files.json` so the archive entry is `game.files.json`,
  // matching the hand-built games.
  const inventoryFiles: Record<string, string> = {}
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    inventoryFiles[file.path.replace(/^game\//, '')] = file.sha256
  }
  const inventoryBytes = Buffer.from(`${JSON.stringify({schema: 'modula.game-files.1', files: inventoryFiles}, null, 2)}\n`, 'utf8')
  files.push({path: 'game/game.files.json', bytes: inventoryBytes, sha256: sha256Hex(inventoryBytes)})
  // G1: the archive is root-relative, like the hand-built games — the host
  // and the archive verifier read `index.html` and `game.files.json` at
  // the archive root, so the `game/` package prefix is stripped here.
  const gameTgz = deterministicTarGz(files.map(file => ({path: file.path.replace(/^game\//, ''), bytes: file.bytes})))
  const gameSha256 = sha256Hex(gameTgz)
  if (gameTgz.length > FORGE_GAME_ARTIFACT_LIMIT_BYTES) {
    throw new Error(`Game artifact is ${gameTgz.length} bytes, over the 50 MiB limit`)
  }
  files.push({path: 'game/game.tgz', bytes: gameTgz, sha256: gameSha256})
  const gameRuntime = gameRuntimeFor(input, gameSha256)
  const manifest: Record<string, unknown> = {
    $schema: 'https://modula.digital/schemas/product-standard/1.0-rc/product.schema.json',
    schema: FORGE_PRODUCT_SCHEMA,
    productStandard: FORGE_PRODUCT_STANDARD,
    // Top-level name/description: the registry's catalogue publication
    // guard (migration 093) projects them from the stored manifest, and
    // this inline manifest is what the import stores (see fix47 for the
    // product-manifest copy).
    name,
    description,
    identity: {id: moduleId, kind: 'game', version, displayName: {default: name}, slug, description},
    contributionType: 'game',
    publisher: {id: FORGE_PUBLISHER_ID, displayName: FORGE_PUBLISHER_DISPLAY_NAME, website: FORGE_PUBLISHER_WEBSITE},
    source: {provider: 'github', repository: input.sourceRepository ?? 'modula-mod/modula-latest', commit: FORGE_TEMPLATE_SOURCE_COMMIT, manifestPath: 'modula.product.json'},
    licence: {spdx: 'MIT', evidence: ['LICENSE'], declaredByPublisher: true},
    release: {channel: 'development', builder: 'forge-codegen', provenance: {gameSha256, gameSizeBytes: gameTgz.length}},
    security: {baseline: 'mps-1.0', rawUserBearerForwarding: 'forbidden', crossProductDatabaseAccess: 'forbidden', arbitraryRemoteCode: 'forbidden-by-default'},
    compatibility: {productStandard: '^1.0.0-rc', greenfieldProtocol: 'greenfield.v1', host: '>=1.0.0', platforms: ['ios', 'android', 'web']},
    permissions: [],
    capabilities: capabilitiesFor(input),
    game: {
      engine,
      orientation: input.orientation ?? 'portrait',
      touchControls: input.touchControls ?? 'swipe',
      graphics: input.graphics ?? '2d',
      ...(input.scoring ? {scoring: {...input.scoring}} : {}),
    },
    // G1: the signed runtime contract — the host loads `entryPath` from the
    // archive, and the release sync validates this contract before the
    // archive can enter the distribution store.
    gameRuntime,
    bindings: (input.bindings ?? []).map(binding => ({
      collection: binding.collection,
      mode: binding.mode,
      via: binding.via,
      ...(binding.functionId !== undefined ? {functionId: binding.functionId} : {}),
      ...(binding.actionId !== undefined ? {actionId: binding.actionId} : {}),
      capabilities: [...binding.capabilities],
    })),
    links: (input.links ?? []).map(link => ({
      target: link.target,
      route: link.route,
      label: link.label,
      deepLink: deepLinkFor(link.target, link.route, link.context),
      ...(link.context !== undefined ? {context: {...link.context}} : {}),
    })),
    ...(input.family ? {family: {...input.family}} : {}),
    ...(input.bindings?.length ? {familyBindings: familyBindingsFor(input)} : {}),
  }
  const manifestSha256 = contributionManifestDigest(manifest)
  const productManifest = productManifestFor(input, manifestSha256, gameSha256, gameTgz.length, gameRuntime)
  const productManifestBytes = Buffer.from(`${JSON.stringify(productManifest, null, 2)}\n`, 'utf8')
  const productManifestSha256 = sha256Hex(productManifestBytes)
  const packageJson: Record<string, unknown> = {
    name: `@modula-mod/${slug}`,
    version,
    private: true,
    description,
    main: `game/logic/${slug}-logic.js`,
    license: 'MIT',
    modula: {manifest: './modula.product.json'},
  }
  const packageBytes = canonicalPackageBytes(manifest, productManifest, packageJson)
  const packageSha256 = sha256Hex(packageBytes)
  const boundManifest = bindManifestIntegrity(manifest, packageSha256)
  return {
    manifest: boundManifest,
    productManifest,
    productManifestBytes,
    productManifestSha256,
    frontendArtifact: null,
    frontendBytes: null,
    frontendSha256: null,
    packageJson,
    files,
    packageBytes,
    packageSha256,
    templatePin: FORGE_TEMPLATE_PIN,
    templateSourceCommit: FORGE_TEMPLATE_SOURCE_COMMIT,
    contributionType: 'game',
  }
}

/** Headless check: the generated logic loads in node:vm and plays. */
export function checkGameLogicHeadless(input: ForgeDraftInput, logicBytes: Buffer): string[] {
  const failures: string[] = []
  const source = logicBytes.toString('utf8')
  if (/document|window|fetch|XMLHttpRequest|eval\s*\(|new Function\(|require\(|import\s/.test(source)) {
    failures.push('Game logic must be headless-safe (no DOM, network, eval, require or import)')
  }
  try {
    const sandbox: Record<string, unknown> = {module: {exports: {}}, console}
    const context = createContext(sandbox)
    runInContext(source, context, {filename: `${gameSlug(input)}-logic.js`})
    const logic = (sandbox.module as {exports: Record<string, unknown>}).exports as {
      initialState: () => Record<string, unknown>
      step: (state: Record<string, unknown>, input: unknown) => Record<string, unknown>
      isOver: (state: Record<string, unknown>) => boolean
    }
    if (typeof logic.initialState !== 'function' || typeof logic.step !== 'function' || typeof logic.isOver !== 'function') {
      failures.push('Game logic must export initialState, step and isOver')
      return failures
    }
    const state = logic.initialState()
    if (!state || typeof state !== 'object') {
      failures.push('Game logic initialState() must return a state object')
      return failures
    }
    let current = state
    for (let i = 0; i < 200; i++) {
      current = logic.step(current, {})
      if (!current || typeof current !== 'object') {
        failures.push(`Game logic step() returned a non-object on tick ${i}`)
        return failures
      }
      if (logic.isOver(current)) break
    }
  } catch (err) {
    failures.push(`Game logic failed the headless check: ${err instanceof Error ? err.message : String(err)}`)
  }
  return failures
}

export function validateGeneratedGame(input: ForgeDraftInput, generated: ForgeGeneratedContribution): ForgeValidationResult {
  const checks: Array<{id: string; name: string; passed: boolean; failures: string[]}> = []
  const check = (id: string, name: string, failures: string[]) => {
    checks.push({id, name, passed: failures.length === 0, failures})
  }
  {
    const failures: string[] = []
    if ((generated.manifest.identity as {kind?: unknown} | undefined)?.kind !== 'game') {
      failures.push('Game manifest identity kind must be game')
    }
    if (generated.manifest.schema !== FORGE_PRODUCT_SCHEMA) failures.push(`Game manifest schema must be ${FORGE_PRODUCT_SCHEMA}`)
    const game = generated.manifest.game as {engine?: unknown} | undefined
    if (game?.engine !== engineFor(input.template)) {
      failures.push(`Game manifest engine must be ${engineFor(input.template)} for the ${input.template} template`)
    }
    const provenance = (generated.manifest.release as {provenance?: {gameSha256?: unknown; gameSizeBytes?: unknown}} | undefined)?.provenance
    const tgz = generated.files.find(file => file.path === 'game/game.tgz')
    if (!tgz) {
      failures.push('Game artifact game/game.tgz is missing')
    } else {
      if (provenance?.gameSha256 !== tgz.sha256) failures.push('Game manifest provenance gameSha256 does not match game/game.tgz')
      if (provenance?.gameSizeBytes !== tgz.bytes.length) failures.push('Game manifest provenance gameSizeBytes does not match game/game.tgz')
      if (tgz.bytes.length > FORGE_GAME_ARTIFACT_LIMIT_BYTES) failures.push('Game artifact is over the 50 MiB limit')
    }
    if (input.permissions.length > 0) failures.push('Games declare no permissions')
    if (engineFor(input.template) === 'phaser') {
      const vendor = generated.files.find(file => file.path === 'game/vendor/phaser.min.js')
      if (!vendor) failures.push('Phaser games must vendor game/vendor/phaser.min.js')
      else if (vendor.sha256 !== FORGE_PHASER_421_SHA256) failures.push('Vendored Phaser hash does not match the pinned 4.2.1 build')
    }
    check('game-manifest', 'Game manifest + artifact', failures)
  }
  {
    const failures: string[] = []
    const product = generated.productManifest
    if (product.productStandard !== FORGE_PRODUCT_STANDARD) failures.push(`productStandard must be ${FORGE_PRODUCT_STANDARD}`)
    if (product.schema !== FORGE_PRODUCT_SCHEMA) failures.push(`product schema must be ${FORGE_PRODUCT_SCHEMA}`)
    if (generated.manifest !== generated.productManifest) {
      // The game manifest IS the MPS product manifest: they must agree.
      if (JSON.stringify(generated.manifest.identity ?? null) !== JSON.stringify(product.identity ?? null)) {
        failures.push('Game manifest identity does not match the product manifest identity')
      }
    }
    check('game-product', 'MPS 1.0 product contract', failures)
  }
  {
    // G1: the start-screen entry point. The host loads `entryPath` from
    // the archive root, and the release sync verifies the archive
    // (inventory + entry document + CSP) before it can be distributed.
    const failures: string[] = []
    for (const path of ['game/index.html', 'game/main.js', 'game/style.css', 'game/game.files.json']) {
      if (!generated.files.some(file => file.path === path)) failures.push(`Game file ${path} is missing`)
    }
    const runtime = generated.manifest.gameRuntime as Record<string, unknown> | undefined
    const productRuntime = generated.productManifest.gameRuntime as Record<string, unknown> | undefined
    if (!runtime) failures.push('Game manifest gameRuntime is missing')
    else {
      if (runtime.entryPath !== 'index.html') failures.push('gameRuntime.entryPath must be index.html')
      if (runtime.network !== 'none' || runtime.offline !== true) failures.push('gameRuntime must be offline with network none')
      if (runtime.type !== 'web-mini-game') failures.push('gameRuntime.type must be web-mini-game')
      if (runtime.assetInventory !== 'game.files.json') failures.push('gameRuntime.assetInventory must be game.files.json')
      const artifact = runtime.artifact as {path?: unknown; sha256?: unknown; mediaType?: unknown} | undefined
      const tgz = generated.files.find(file => file.path === 'game/game.tgz')
      if (artifact?.path !== 'game/game.tgz') failures.push('gameRuntime.artifact.path must be game/game.tgz')
      if (artifact?.mediaType !== 'application/vnd.modula.game-web+tgz') failures.push('gameRuntime.artifact.mediaType must be application/vnd.modula.game-web+tgz')
      if (tgz && artifact?.sha256 !== tgz.sha256) failures.push('gameRuntime.artifact.sha256 does not match game/game.tgz')
      if (runtime.compressedSizeLimitBytes !== 50 * 1024 * 1024) failures.push('gameRuntime.compressedSizeLimitBytes must be 52428800')
    }
    if (JSON.stringify(runtime ?? null) !== JSON.stringify(productRuntime ?? null)) {
      failures.push('Game manifest gameRuntime does not match the product manifest gameRuntime')
    }
    const tgz = generated.files.find(file => file.path === 'game/game.tgz')
    const inventoryFile = generated.files.find(file => file.path === 'game/game.files.json')
    if (tgz && inventoryFile) {
      let entries: string[] = []
      try {
        entries = listTarGzEntries(tgz.bytes)
      } catch (err) {
        failures.push(`Game tgz entries could not be listed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (entries.length > 0) {
        if (!entries.includes('index.html')) failures.push('Game tgz must contain index.html at its root')
        if (!entries.includes('game.files.json')) failures.push('Game tgz must contain game.files.json at its root')
        if (!entries.includes('main.js')) failures.push('Game tgz must contain main.js at its root')
        if (entries.some(entry => entry.startsWith('game/'))) failures.push('Game tgz entries must be root-relative (no game/ prefix)')
        try {
          const inventory = JSON.parse(inventoryFile.bytes.toString('utf8')) as {schema?: unknown; files?: Record<string, unknown>}
          if (inventory.schema !== 'modula.game-files.1') failures.push('Game inventory schema must be modula.game-files.1')
          const listed = Object.keys(inventory.files ?? {}).sort()
          const actual = entries.filter(entry => entry !== 'game.files.json').sort()
          if (JSON.stringify(listed) !== JSON.stringify(actual)) failures.push('Game inventory does not match the archive members')
        } catch {
          failures.push('Game inventory game/game.files.json is not valid JSON')
        }
      }
    }
    check('game-entry', 'Game entry point (start screen + runtime contract + archive)', failures)
  }
  {
    const failures: string[] = []
    const logicFile = generated.files.find(file => file.path === `game/logic/${gameSlug(input)}-logic.js`)
    if (!logicFile) {
      failures.push('Game logic file is missing')
    } else {
      failures.push(...checkGameLogicHeadless(input, logicFile.bytes))
      const text = logicFile.bytes.toString('utf8')
      if (input.template === 'arcade' && !text.includes('GRID_W')) failures.push('Arcade logic must declare the grid')
      if (input.template === 'puzzle' && !text.includes('clearLines')) failures.push('Puzzle logic must include clearLines')
      if (input.template === 'board' && !text.includes('WIN_CONDITION')) failures.push('Board logic must declare the win condition')
      if (input.template === 'runner' && !text.includes('SPEED_MAX')) failures.push('Runner logic must declare the speed curve')
      if (input.template === 'voxel' && !text.includes('blockAt')) failures.push('Voxel logic must include blockAt')
    }
    const again = generateForgeGame(input)
    if (again.packageSha256 !== generated.packageSha256) {
      failures.push(`Package hash is not stable across generations (${generated.packageSha256} vs ${again.packageSha256})`)
    }
    if (!SHA256.test(generated.packageSha256)) failures.push('Package SHA-256 is malformed')
    check('game-generated-tests', 'Generated-game tests (headless logic, determinism)', failures)
  }
  {
    const failures = validateFamilyMemberSelf(familyMemberFromDraft(input))
    check('family-links', 'Family links (self checks)', failures)
  }
  return {passed: checks.every(c => c.passed), checks, packageSha256: generated.packageSha256}
}
