/**
 * Generated Phaser scene: com.example.modula-game.
 *
 * The engine is the vendored Phaser 4.2.1 (game/vendor/phaser.min.js),
 * never generated. This scene wires the generated logic to it.
 */
import Phaser from './vendor/phaser.min.js'
import logic from './logic/modula-game-logic.js'

export default class GameScene extends Phaser.Scene {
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

export function createGame(parent) {
  return new Phaser.Game({type: Phaser.AUTO, parent, width: 800, height: 600, scene: [GameScene]});
}