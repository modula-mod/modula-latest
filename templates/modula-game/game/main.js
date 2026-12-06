/**
 * Generated game bootstrap: com.example.modula-game.
 *
 * Classic script. Wires the start screen to the engine and starts
 * the game when Play is pressed.
 */
(function () {
  'use strict';
  function showError(root, message) {
    root.textContent = message;
  }
  function startGame(root) {
    var game = window.ModulaGameGame;
    if (!game || typeof game.createGame !== 'function') { showError(root, 'The game engine did not load.'); return; }
    game.createGame(root);
  }
  function start() {
    var root = document.getElementById('game');
    var startScreen = document.getElementById('start');
    var play = document.getElementById('play');
    if (!root || !startScreen || !play) return;
    play.addEventListener('click', function () {
      startScreen.hidden = true;
      root.hidden = false;
      try { startGame(root); } catch (err) { showError(root, 'The game could not start.'); }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
