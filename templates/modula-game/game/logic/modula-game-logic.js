/**
 * Generated game logic: com.example.modula-game (arcade).
 *
 * Pure, headless-safe, no DOM, no network, no randomness.
 * Forge codegen output — do not hand-edit.
 */
'use strict';

const GRID_W = 20;
const GRID_H = 20;
const SPEED_START = 170;
const SPEED_STEP = 8;
const SPEED_MIN = 70;
const LIVES = 3;
const COLLECTIBLE = "pellet";
const HAZARD = "wall";

function initialState() {
  return {score: 0, lives: LIVES, level: 1, tick: 0, speedMs: SPEED_START, snake: [{x: Math.floor(GRID_W / 2), y: Math.floor(GRID_H / 2)}], dir: {x: 1, y: 0}, food: {x: Math.floor(GRID_W / 2) + 3, y: Math.floor(GRID_H / 2)}, over: false};
}

function step(state, input) {
  if (state.over) return state;
  const dir = input && input.dir ? input.dir : state.dir;
  if (dir.x === -state.dir.x && dir.y === -state.dir.y) return state;
  const head = state.snake[0];
  const next = {x: head.x + dir.x, y: head.y + dir.y};
  if (next.x < 0 || next.y < 0 || next.x >= GRID_W || next.y >= GRID_H) {
    const lives = state.lives - 1;
    return {...state, lives, over: lives <= 0, snake: [{x: Math.floor(GRID_W / 2), y: Math.floor(GRID_H / 2)}], dir: {x: 1, y: 0}};
  }
  if (state.snake.some((seg) => seg.x === next.x && seg.y === next.y)) {
    const lives = state.lives - 1;
    return {...state, lives, over: lives <= 0};
  }
  const ate = next.x === state.food.x && next.y === state.food.y;
  const snake = [next, ...state.snake];
  if (!ate) snake.pop();
  const score = ate ? state.score + 10 : state.score;
  const level = 1 + Math.floor(score / 100);
  const speedMs = Math.max(SPEED_MIN, SPEED_START - (level - 1) * SPEED_STEP);
  const food = ate ? {x: (state.food.x + 7) % GRID_W, y: (state.food.y + 5) % GRID_H} : state.food;
  return {...state, snake, dir, score, level, speedMs, food, tick: state.tick + 1};
}

function isOver(state) { return state.over; }

// UMD: a browser global and a Node CommonJS module, like the hand-built games.
(function (root) {
  'use strict';
  var api = {initialState, step, isOver};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ModulaGameLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);