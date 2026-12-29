/**
 * engine.js
 * Deterministic fixed-timestep simulation loop, delta-time clamping,
 * spiral-of-death safeguard, typing-timer scheduler, state machine,
 * and entity pipeline for Astro Catcher.
 *
 * Physics, spawn intervals, and typing timers all advance inside `_fixedStep(FIXED_DT)`
 * using WORLD coordinates so gameplay feels identical across 60Hz, 120Hz, and 144Hz displays.
 */

import { getLevelConfig, pickSpawnKind } from './levels.js';
import { WORLD } from './render.js';

export const GameState = Object.freeze({
  MENU: 'menu',
  PLAYING: 'playing',
  PAUSED: 'paused',
  LEVEL_COMPLETE: 'levelComplete',
  GAMEOVER: 'gameover',
});

/** Fixed simulation step: 60 Hz (16.6667 ms). */
export const FIXED_DT = 1 / 60;

/** Maximum real frame delta accepted (50 ms) to prevent jumps after tab switches. */
export const MAX_FRAME_DT = 0.05;

/** Spiral-of-death cap on fixed updates executed in a single rendered frame. */
export const MAX_STEPS_PER_FRAME = 5;

export class GameEngine {
  /**
   * @param {Object} options
   * @param {import('./render.js').Renderer} options.renderer
   * @param {import('./audio.js').AudioManager} options.audio
   * @param {(phase: string, snapshot: Object) => void} [options.onStateChange]
   * @param {(hud: Object) => void} [options.onHudChange]
   * @param {(text: string) => void} [options.onStatus]
   * @param {(metrics: Object) => void} [options.onTelemetry]
   */
  constructor({ renderer, audio, onStateChange, onHudChange, onStatus, onTelemetry }) {
    this.renderer = renderer;
    this.audio = audio;
    this.onStateChange = onStateChange || (() => {});
    this.onHudChange = onHudChange || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onTelemetry = onTelemetry || (() => {});

    this.rafId = 0;
    this.lastTimestamp = 0;
    this.accumulator = 0;
    this.running = false;
    this.spawnTimer = 0;

    // Deterministic timer scheduler advanced only by FIXED_DT (for typing prompts & wave events).
    this._nextTimerId = 1;
    /** @type {Array<{ id: number, remaining: number, callback: () => void, repeat: number | null }>} */
    this._timers = [];

    // Smoothed frame-rate telemetry.
    this._telemetry = {
      frameCount: 0,
      tickCount: 0,
      elapsed: 0,
      fps: 60,
      ups: 60,
      clampedFrames: 0,
    };

    this.input = {
      left: false,
      right: false,
      pointerX: null,
    };

    const startX = WORLD.width / 2;
    const startY = WORLD.height - 62;

    this.state = {
      phase: GameState.MENU,
      time: 0, // Monotonic simulation clock in seconds (fixed-step driven)
      tick: 0, // Total fixed steps executed
      score: 0,
      lives: 3,
      level: 1,
      levelConfig: getLevelConfig(1),
      player: {
        x: startX,
        y: startY,
        prevX: startX,
        prevY: startY,
        vx: 0,
        width: 96,
        height: 28,
        speed: 580,
      },
      entities: [],
      particles: [],
      popups: [],
    };
  }

  /** Start the fixed-timestep update loop and render cycle. */
  start() {
    if (this.running) return;
    this.running = true;
    this.resetClock();
    this._syncPlayerBounds();
    this._emitState();
    this._emitHud();
    this._emitTelemetry();

    const loop = (timestamp) => {
      if (!this.running) return;

      const rawDt = (timestamp - this.lastTimestamp) / 1000;
      this.lastTimestamp = timestamp;

      // Guard against negative or huge frame deltas (clock skew, tab suspend, debugger pause).
      const safeRaw = Number.isFinite(rawDt) && rawDt > 0 ? rawDt : 0;
      if (safeRaw > MAX_FRAME_DT) {
        this._telemetry.clampedFrames += 1;
      }
      const clampedDt = Math.min(safeRaw, MAX_FRAME_DT);

      if (this.state.phase !== GameState.PAUSED) {
        this.accumulator += clampedDt;

        let steps = 0;
        while (this.accumulator >= FIXED_DT && steps < MAX_STEPS_PER_FRAME) {
          this._fixedStep(FIXED_DT);
          this.accumulator -= FIXED_DT;
          steps += 1;
          this._telemetry.tickCount += 1;
        }

        // If we hit the spiral-of-death cap, discard leftover debt so simulation stays responsive.
        if (steps === MAX_STEPS_PER_FRAME && this.accumulator > FIXED_DT) {
          this.accumulator = 0;
        }
      }

      const alpha = this.state.phase === GameState.PAUSED ? 1 : this.accumulator / FIXED_DT;
      this.renderer.render(this.state, alpha);

      // Update lightweight telemetry every 0.5 s.
      this._telemetry.frameCount += 1;
      this._telemetry.elapsed += clampedDt;
      if (this._telemetry.elapsed >= 0.5) {
        this._telemetry.fps = Math.round(this._telemetry.frameCount / this._telemetry.elapsed);
        this._telemetry.ups = Math.round(this._telemetry.tickCount / this._telemetry.elapsed);
        this._telemetry.frameCount = 0;
        this._telemetry.tickCount = 0;
        this._telemetry.elapsed = 0;
        this._emitTelemetry();
      }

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

  /**
   * Reset timing reference & leftover accumulator so resuming after a pause or
   * tab switch never produces a catch-up jump.
   */
  resetClock() {
    this.lastTimestamp = performance.now();
    this.accumulator = 0;
  }

  /** Keep canvas backing store and centered playfield updated on resize/DPR change. */
  handleResize() {
    this.renderer.resize();
    this._syncPlayerBounds();
    this._emitTelemetry();
  }

  /**
   * Schedule a deterministic simulation timer driven strictly by FIXED_DT.
   * Ideal for typing word deadlines, wave cues, and combo decay windows.
   * @param {number} durationSec
   * @param {() => void} callback
   * @param {Object} [opts]
   * @param {boolean} [opts.repeat=false]
   * @returns {number} Timer handle ID
   */
  scheduleTimer(durationSec, callback, { repeat = false } = {}) {
    const id = this._nextTimerId++;
    const safeDuration = Math.max(FIXED_DT, durationSec);
    this._timers.push({
      id,
      remaining: safeDuration,
      callback,
      repeat: repeat ? safeDuration : null,
    });
    return id;
  }

  /**
   * Cancel a previously scheduled fixed-step timer.
   * @param {number} id
   */
  cancelTimer(id) {
    const idx = this._timers.findIndex((t) => t.id === id);
    if (idx !== -1) this._timers.splice(idx, 1);
  }

  /** Clear all active fixed-step timers. */
  clearTimers() {
    this._timers.length = 0;
  }

  /** Start a fresh run from level 1. */
  startNewGame() {
    this.state.score = 0;
    this.state.level = 1;
    this.state.levelConfig = getLevelConfig(1);
    this.state.lives = this.state.levelConfig.startingLives;
    this._resetRound();
    this.resetClock();
    this._setPhase(GameState.PLAYING);
    this._emitHud();
    this._emitTelemetry();
  }

  /** Advance to the next level while preserving score. */
  nextLevel() {
    this.state.level += 1;
    this.state.levelConfig = getLevelConfig(this.state.level);
    this._resetRound();
    this.resetClock();
    this._setPhase(GameState.PLAYING);
    this._emitHud();
    this._emitTelemetry();
  }

  pause() {
    if (this.state.phase !== GameState.PLAYING) return;
    this._setPhase(GameState.PAUSED);
    this.onStatus('Paused');
  }

  resume() {
    if (this.state.phase !== GameState.PAUSED) return;
    this.resetClock();
    this._setPhase(GameState.PLAYING);
    this._emitTelemetry();
  }

  togglePause() {
    if (this.state.phase === GameState.PLAYING) {
      this.pause();
    } else if (this.state.phase === GameState.PAUSED) {
      this.resume();
    }
  }

  returnToMenu() {
    this.clearTimers();
    this.state.entities = [];
    this.state.particles = [];
    this.state.popups = [];
    this.input.pointerX = null;
    this.resetClock();
    this._setPhase(GameState.MENU);
    this._emitTelemetry();
  }

  /** @param {'left' | 'right'} dir @param {boolean} pressed */
  setDirectionalInput(dir, pressed) {
    this.input[dir] = pressed;
    if (pressed) {
      this.input.pointerX = null;
    }
  }

  /**
   * Set target X in logical WORLD coordinates (0..WORLD.width).
   * @param {number | null} worldX
   */
  setPointerX(worldX) {
    this.input.pointerX = worldX;
  }

  /** @private */
  _resetRound() {
    this.clearTimers();
    this.state.entities = [];
    this.state.particles = [];
    this.state.popups = [];
    this.spawnTimer = 0.45;
    this.input.pointerX = null;
    this.state.player.x = WORLD.width / 2;
    this.state.player.prevX = WORLD.width / 2;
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
    p.y = WORLD.height - 62;
    p.prevY = p.y;
    const half = p.width / 2 + 24;
    p.x = Math.min(Math.max(p.x, half), WORLD.width - half);
    p.prevX = p.x;
  }

  /** @private — snapshot previous positions for sub-frame render interpolation */
  _snapshotPreviousTransforms() {
    const p = this.state.player;
    p.prevX = p.x;
    p.prevY = p.y;

    for (const e of this.state.entities) {
      e.prevX = e.x;
      e.prevY = e.y;
      e.prevRotation = e.rotation;
    }

    for (const part of this.state.particles) {
      part.prevX = part.x;
      part.prevY = part.y;
    }

    for (const pop of this.state.popups) {
      pop.prevX = pop.x;
      pop.prevY = pop.y;
    }
  }

  /** @private — advance simulation by exactly one fixed timestep (`FIXED_DT`) */
  _fixedStep(dt) {
    this._snapshotPreviousTransforms();
    this.state.time += dt;
    this.state.tick += 1;

    const bgSpeed = this.state.phase === GameState.PLAYING ? 1.15 : 0.45;
    this.renderer.updateBackground(dt, bgSpeed);

    this._updateParticles(dt);
    this._updatePopups(dt);

    if (this.state.phase !== GameState.PLAYING) {
      // Gently glide catcher back to center on non-playing screens.
      const center = WORLD.width / 2;
      const diff = center - this.state.player.x;
      this.state.player.vx = diff * 2.5;
      this.state.player.x += this.state.player.vx * dt;
      return;
    }

    this._updateTimers(dt);
    this._updatePlayer(dt);
    this._updateSpawner(dt);
    this._updateEntities(dt);
  }

  /** @private */
  _updateTimers(dt) {
    if (this._timers.length === 0) return;

    const due = [];
    for (let i = this._timers.length - 1; i >= 0; i--) {
      const timer = this._timers[i];
      timer.remaining -= dt;
      if (timer.remaining <= 1e-9) {
        due.push(timer);
        if (timer.repeat !== null) {
          timer.remaining += timer.repeat;
        } else {
          this._timers.splice(i, 1);
        }
      }
    }

    for (const timer of due) {
      timer.callback();
    }
  }

  /** @private */
  _updatePlayer(dt) {
    const p = this.state.player;
    const minX = p.width / 2 + 24;
    const maxX = WORLD.width - p.width / 2 - 24;

    if (this.input.pointerX !== null) {
      const target = Math.min(Math.max(this.input.pointerX, minX), maxX);
      const diff = target - p.x;
      p.vx = Math.max(-p.speed * 1.45, Math.min(p.speed * 1.45, diff * 12));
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
    this.spawnTimer += cfg.spawnInterval * (0.82 + Math.random() * 0.36);

    const kind = pickSpawnKind(cfg);
    const radius = kind === 'comet' ? 13 : kind === 'hazard' ? 17 : 14;
    const margin = radius + 48;
    const x = margin + Math.random() * Math.max(10, WORLD.width - margin * 2);
    const y = -radius * 2;
    const rotation = Math.random() * Math.PI * 2;
    const speed =
      cfg.fallSpeedMin +
      Math.random() * (cfg.fallSpeedMax - cfg.fallSpeedMin) +
      (kind === 'comet' ? 55 : 0);

    this.state.entities.push({
      kind,
      x,
      y,
      prevX: x,
      prevY: y,
      radius,
      vy: speed,
      rotation,
      prevRotation: rotation,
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

      // Simple AABB-vs-circle catch check against the player cradle in world space.
      const hitX = Math.abs(entity.x - p.x) <= p.width * 0.52 + entity.radius * 0.65;
      const hitY = Math.abs(entity.y - p.y) <= p.height * 0.65 + entity.radius * 0.65;

      if (hitX && hitY) {
        this._handleCatch(entity);
        if (this.state.phase !== GameState.PLAYING) return;
        continue;
      }

      if (entity.y - entity.radius > WORLD.height + 16) {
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
      this._spawnBurst(entity.x, entity.y, '#ef4444', 10);
      this._spawnBurst(entity.x, entity.y, '#f59e0b', 6);
      this._spawnPopup(entity.x, entity.y - 12, 'BREACH -1', '#fb7185');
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
      this._spawnBurst(entity.x, entity.y, '#22d3ee', 10);
      this._spawnBurst(entity.x, entity.y, '#a5f3fc', 5);
      this._spawnPopup(entity.x, entity.y - 10, `+${entity.points}`, '#a5f3fc');
    } else {
      this.audio.playCatch();
      this._spawnBurst(entity.x, entity.y, '#fbbf24', 8);
      this._spawnBurst(entity.x, entity.y, '#fde68a', 4);
      this._spawnPopup(entity.x, entity.y - 10, `+${entity.points}`, '#fde68a');
    }

    this._emitHud();

    if (this.state.score >= this.state.levelConfig.targetScore) {
      this.audio.playLevelComplete();
      this._setPhase(GameState.LEVEL_COMPLETE);
      this.onStatus(`Sector ${this.state.level} cleared`);
    }
  }

  /** @private */
  _spawnPopup(x, y, text, color) {
    this.state.popups.push({
      x,
      y,
      prevX: x,
      prevY: y,
      vy: -56,
      text,
      color,
      life: 0.72,
      maxLife: 0.72,
    });
  }

  /** @private */
  _updatePopups(dt) {
    if (this.state.popups.length === 0) return;

    const alive = [];
    for (const pop of this.state.popups) {
      pop.life -= dt;
      if (pop.life <= 0) continue;
      pop.y += pop.vy * dt;
      pop.vy *= Math.pow(0.45, dt);
      alive.push(pop);
    }
    this.state.popups = alive;
  }

  /** @private */
  _spawnBurst(x, y, color, count) {
    for (let i = 0; i < count; i++) {
      const angle = (Math.PI * 2 * i) / count + Math.random() * 0.4;
      const speed = 70 + Math.random() * 140;
      const life = 0.28 + Math.random() * 0.22;
      this.state.particles.push({
        x,
        y,
        prevX: x,
        prevY: y,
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

  /** @private */
  _emitTelemetry() {
    const metrics = {
      fps: this._telemetry.fps,
      ups: this._telemetry.ups,
      fixedHz: Math.round(1 / FIXED_DT),
      clampedFrames: this._telemetry.clampedFrames,
      dpr: this.renderer.dpr,
      worldWidth: WORLD.width,
      worldHeight: WORLD.height,
      playfieldScale: this.renderer.playfield.scale,
      phase: this.state.phase,
      level: this.state.level,
      levelName: this.state.levelConfig.name,
    };

    this.onTelemetry(metrics);

    if (this.state.phase === GameState.PAUSED) {
      this.onStatus('Paused');
    } else if (this.state.phase === GameState.PLAYING) {
      this.onStatus(
        `L${metrics.level} ${metrics.levelName} • ${metrics.fps} FPS • ${metrics.fixedHz}Hz fixed • ${metrics.dpr}x DPR`,
      );
    } else {
      this.onStatus(
        `${metrics.worldWidth}×${metrics.worldHeight} orbital • ${metrics.dpr}x DPR • ${metrics.fixedHz}Hz fixed`,
      );
    }
  }
}
