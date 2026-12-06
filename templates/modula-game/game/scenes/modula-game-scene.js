/**
 * Generated Phaser scene: com.example.modula-game.
 *
 * Classic script (no imports): the engine is the global Phaser
 * from the vendored UMD build, the logic is the global from the
 * UMD logic file. The bootstrap (game/main.js) calls
 * window.ModulaGameGame.createGame(parent).
 */
(function () {
  'use strict';
  var Phaser = window.Phaser;
  var logic = window.ModulaGameLogic;
  if (!Phaser || !logic) return;

  class GameScene extends Phaser.Scene {
    constructor() { super('game'); this.state = logic.initialState(); }

    create() {
      this.scoreText = this.add.text(16, 16, 'Score: 0', {fontSize: '20px', color: '#fff'});
      this.input.keyboard.on('keydown', (event) => {
        const dirs = {ArrowUp: {x: 0, y: -1}, ArrowDown: {x: 0, y: 1}, ArrowLeft: {x: -1, y: 0}, ArrowRight: {x: 1, y: 0}};
        const dir = dirs[event.key];
        if (dir) this.state = logic.step(this.state, {dir});
      });
      this.time.addEvent({delay: 150, loop: true, callback: () => {
        this.state = logic.step(this.state, {});
        this.scoreText.setText('Score: ' + this.state.score);
        if (logic.isOver(this.state)) this.scene.restart();
      }});
    }
  }

  function createGame(parent) {
    return new Phaser.Game({type: Phaser.AUTO, parent, width: 800, height: 600, scene: [GameScene]});
  }

  window.ModulaGameGame = {createGame: createGame};
})();