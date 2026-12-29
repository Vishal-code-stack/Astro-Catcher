/**
 * engine.js
 * Core simulation loop, state machine, input controller, and entity pipeline
 * for Astro Catcher. Decoupled from DOM overlays via callbacks.
 */

import { getLevelConfig, pickSpawnKind } from './levels.js';

export const GameState = Object.freeze({
  MENU: 'menu',
  PLAYING: 'playing',
  PAUSED: 'paused',
  LEVEL_COMPLETE: 'levelComplete',
  GAMEOVER: 'gameover',
});

const MAX_DT = 0.05; // Clamp frame delta (50 ms) to keep simulation stable across tabs.

export class GameEngine {
  /**
   * @param {Object} options
   * @param {import('./render.js').Renderer} options.renderer
   * @param {import('./audio.js').AudioManager} options.audio
   * @param {(phase: string, snapshot: Object) => void} [options.onStateChange]
   * @param {(hud: Object) => void} [options.onHudChange]
   * @param {(text: string) => void} [options.onStatus]
   */
  constructor({ renderer, audio, onStateChange, onHudChange, onStatus }) {
    this.renderer = renderer;
    this.audio = audio;
    this.onStateChange = onStateChange || (() => {});
    this.onHudChange = onHudChange || (() => {});
    this.onStatus = onStatus || (() => {});

    this.rafId = 0;
    this.lastTimestamp = 0;
    this.spawnTimer = 0;
    this.running = false;

    this.input = {
      left: false,
      right: false,
      pointerX: null,
    };

    this.state = {
      phase: GameState.MENU,
      time: 0,
      score: 0,
      lives: 3,
      level: 1,
      levelConfig: getLevelConfig(1),
      player: {
        x: renderer.width / 2,
        y: renderer.height - 64,
        vx: 0,
        width: 96,
        height: 28,
        speed: 560,
      },
      entities: [],
      particles: [],
    };
  }

  /** Start the render/update loop in the menu state. */
  start() {
    if (this.running) return;
    this.running = true;
    this.lastTimestamp = performance.now();
    this._syncPlayerBounds();
    this._emitState();
    this._emitHud();
    this.onStatus('Ready • ES Modules');

    const loop = (timestamp) => {
      if (!this.running) return;
      const rawDt = (timestamp - this.lastTimestamp) / 1000;
      this.lastTimestamp = timestamp;
      const dt = Math.min(Math.max(rawDt, 0), MAX_DT);

      this._tick(dt);
      this.renderer.render(this.state);
      this.rafId = window.requestAnimationFrame(loop);
    };

    this.rafId = window.requestAnimationFrame(loop);
  }

  /** Stop the loop cleanly. */
  destroy() {
    this.running = false;
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  /** Keep canvas size and player position aligned on window resize. */
  handleResize() {
    this.renderer.resize();
    this._syncPlayerBounds();
  }

  /** Start a fresh run from level 1. */
  startNewGame() {
    this.state.score = 0;
    this.state.level = 1;
    this.state.levelConfig = getLevelConfig(1);
    this.state.lives = this.state.levelConfig.startingLives;
    this._resetRound();
    this._setPhase(GameState.PLAYING);
    this._emitHud();
    this.onStatus(`Level ${this.state.level} • ${this.state.levelConfig.name}`);
  }

  /** Advance to the next level while preserving score. */
  nextLevel() {
    this.state.level += 1;
    this.state.levelConfig = getLevelConfig(this.state.level);
    this._resetRound();
    this._setPhase(GameState.PLAYING);
    this._emitHud();
    this.onStatus(`Level ${this.state.level} • ${this.state.levelConfig.name}`);
  }

  pause() {
    if (this.state.phase !== GameState.PLAYING) return;
    this._setPhase(GameState.PAUSED);
    this.onStatus('Paused');
  }

  resume() {
    if (this.state.phase !== GameState.PAUSED) return;
    this.lastTimestamp = performance.now();
    this._setPhase(GameState.PLAYING);
    this.onStatus(`Level ${this.state.level} • ${this.state.levelConfig.name}`);
  }

  togglePause() {
    if (this.state.phase === GameState.PLAYING) {
      this.pause();
    } else if (this.state.phase === GameState.PAUSED) {
      this.resume();
    }
  }

  returnToMenu() {
    this.state.entities = [];
    this.state.particles = [];
    this.input.pointerX = null;
    this._setPhase(GameState.MENU);
    this.onStatus('Ready • ES Modules');
  }

  /** @param {'left' | 'right'} dir @param {boolean} pressed */
  setDirectionalInput(dir, pressed) {
    this.input[dir] = pressed;
    if (pressed) {
      this.input.pointerX = null;
    }
  }

  /** @param {number | null} x */
  setPointerX(x) {
    this.input.pointerX = x;
  }

  /** @private */
  _resetRound() {
    this.state.entities = [];
    this.state.particles = [];
    this.spawnTimer = 0.45;
    this.input.pointerX = null;
    this.state.player.x = this.renderer.width / 2;
    this.state.player.vx = 0;
    this._syncPlayerBounds();
  }

  /** @private */
  _setPhase(phase) {
    this.state.phase = phase;
    this._emitState();
  }

  /** @private */
  _syncPlayerBounds() {
    const p = this.state.player;
    p.y = Math.max(80, this.renderer.height - 64);
    const half = p.width / 2 + 12;
    p.x = Math.min(Math.max(p.x, half), Math.max(half, this.renderer.width - half));
  }

  /** @private */
  _tick(dt) {
    this.state.time += dt;

    if (this.state.phase === GameState.PAUSED) {
      return;
    }

    const bgSpeed = this.state.phase === GameState.PLAYING ? 1.15 : 0.45;
    this.renderer.updateBackground(dt, bgSpeed);

    this._updateParticles(dt);

    if (this.state.phase !== GameState.PLAYING) {
      // Gently glide player back toward center on non-playing screens.
      const center = this.renderer.width / 2;
      const diff = center - this.state.player.x;
      this.state.player.vx = diff * 2.5;
      this.state.player.x += this.state.player.vx * dt;
      return;
    }

    this._updatePlayer(dt);
    this._updateSpawner(dt);
    this._updateEntities(dt);
  }

  /** @private */
  _updatePlayer(dt) {
    const p = this.state.player;
    const minX = p.width / 2 + 12;
    const maxX = Math.max(minX, this.renderer.width - p.width / 2 - 12);

    if (this.input.pointerX !== null) {
      const target = Math.min(Math.max(this.input.pointerX, minX), maxX);
      const diff = target - p.x;
      p.vx = Math.max(-p.speed * 1.4, Math.min(p.speed * 1.4, diff * 12));
    } else {
      const dir = (this.input.right ? 1 : 0) - (this.input.left ? 1 : 0);
      if (dir !== 0) {
        p.vx = dir * p.speed;
      } else {
        p.vx *= Math.pow(0.001, dt);
        if (Math.abs(p.vx) < 2) p.vx = 0;
      }
    }

    p.x = Math.min(Math.max(p.x + p.vx * dt, minX), maxX);
  }

  /** @private */
  _updateSpawner(dt) {
    this.spawnTimer -= dt;
    if (this.spawnTimer > 0) return;

    const cfg = this.state.levelConfig;
    this.spawnTimer = cfg.spawnInterval * (0.82 + Math.random() * 0.36);

    const kind = pickSpawnKind(cfg);
    const radius = kind === 'comet' ? 13 : kind === 'hazard' ? 17 : 14;
    const margin = radius + 24;
    const x = margin + Math.random() * Math.max(10, this.renderer.width - margin * 2);
    const speed =
      cfg.fallSpeedMin +
      Math.random() * (cfg.fallSpeedMax - cfg.fallSpeedMin) +
      (kind === 'comet' ? 55 : 0);

    this.state.entities.push({
      kind,
      x,
      y: -radius * 2,
      radius,
      vy: speed,
      rotation: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * (kind === 'hazard' ? 2.4 : 1.4),
      points: kind === 'comet' ? 25 : kind === 'star' ? 10 : 0,
    });
  }

  /** @private */
  _updateEntities(dt) {
    const p = this.state.player;
    const remaining = [];

    for (const entity of this.state.entities) {
      entity.y += entity.vy * dt;
      entity.rotation += entity.spin * dt;

      // Simple AABB-vs-circle catch check against the player cradle.
      const hitX = Math.abs(entity.x - p.x) <= p.width * 0.52 + entity.radius * 0.65;
      const hitY = Math.abs(entity.y - p.y) <= p.height * 0.65 + entity.radius * 0.65;

      if (hitX && hitY) {
        this._handleCatch(entity);
        if (this.state.phase !== GameState.PLAYING) return;
        continue;
      }

      if (entity.y - entity.radius > this.renderer.height + 16) {
        if (entity.kind !== 'hazard') {
          this.audio.playMiss();
        }
        continue;
      }

      remaining.push(entity);
    }

    this.state.entities = remaining;
  }

  /** @private */
  _handleCatch(entity) {
    if (entity.kind === 'hazard') {
      this.state.lives = Math.max(0, this.state.lives - 1);
      this.audio.playHazard();
      this._spawnBurst(entity.x, entity.y, '#fb7185', 14);
      this._emitHud();

      if (this.state.lives <= 0) {
        this.audio.playGameOver();
        this._setPhase(GameState.GAMEOVER);
        this.onStatus('Game Over');
      }
      return;
    }

    this.state.score += entity.points;
    if (entity.kind === 'comet') {
      this.audio.playBonus();
      this._spawnBurst(entity.x, entity.y, '#67e8f9', 12);
    } else {
      this.audio.playCatch();
      this._spawnBurst(entity.x, entity.y, '#fde047', 8);
    }

    this._emitHud();

    if (this.state.score >= this.state.levelConfig.targetScore) {
      this.audio.playLevelComplete();
      this._setPhase(GameState.LEVEL_COMPLETE);
      this.onStatus(`Sector ${this.state.level} cleared`);
    }
  }

  /** @private — minimal burst hook ready for Phase 2+ FX */
  _spawnBurst(x, y, color, count) {
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / count + Math.random() * 0.4;
      const speed = 70 + Math.random() * 140;
      const life = 0.28 + Math.random() * 0.22;
      this.state.particles.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        size: 2 + Math.random() * 2.5,
        color,
        life,
        maxLife: life,
      });
    }
  }

  /** @private */
  _updateParticles(dt) {
    if (this.state.particles.length === 0) return;

    const alive = [];
    for (const part of this.state.particles) {
      part.life -= dt;
      if (part.life <= 0) continue;
      part.x += part.vx * dt;
      part.y += part.vy * dt;
      part.vx *= Math.pow(0.15, dt);
      part.vy *= Math.pow(0.15, dt);
      alive.push(part);
    }
    this.state.particles = alive;
  }

  /** @private */
  _emitState() {
    this.onStateChange(this.state.phase, {
      score: this.state.score,
      level: this.state.level,
      lives: this.state.lives,
      levelConfig: this.state.levelConfig,
    });
  }

  /** @private */
  _emitHud() {
    this.onHudChange({
      score: this.state.score,
      goal: this.state.levelConfig.targetScore,
      level: this.state.level,
      lives: this.state.lives,
    });
  }
}
