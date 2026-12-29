/**
 * engine.js
 * Strict finite state machine, deterministic fixed-timestep simulation loop,
 * delta-time clamping, transition input locking, typing-timer scheduler,
 * and entity pipeline for Astro Catcher (Phase 4).
 */

import { getLevelConfig, pickSpawnKind } from './levels.js';
import { WORLD } from './render.js';

/** Strict game states covering the full two-sector mission flow. */
export const GameState = Object.freeze({
  TITLE: 'TITLE',
  L1_INTRO: 'L1_INTRO',
  PLAYING_L1: 'PLAYING_L1',
  L2_INTRO: 'L2_INTRO',
  PLAYING_L2: 'PLAYING_L2',
  PAUSED: 'PAUSED',
  WIN: 'WIN',
  LOSE: 'LOSE',
});

/** Exhaustive allowed transition table. Illegal transitions are rejected. */
export const VALID_TRANSITIONS = Object.freeze({
  [GameState.TITLE]: Object.freeze([GameState.L1_INTRO]),
  [GameState.L1_INTRO]: Object.freeze([GameState.PLAYING_L1, GameState.TITLE]),
  [GameState.PLAYING_L1]: Object.freeze([
    GameState.PAUSED,
    GameState.L2_INTRO,
    GameState.LOSE,
    GameState.TITLE,
  ]),
  [GameState.L2_INTRO]: Object.freeze([GameState.PLAYING_L2, GameState.TITLE]),
  [GameState.PLAYING_L2]: Object.freeze([
    GameState.PAUSED,
    GameState.WIN,
    GameState.LOSE,
    GameState.TITLE,
  ]),
  [GameState.PAUSED]: Object.freeze([
    GameState.PLAYING_L1,
    GameState.PLAYING_L2,
    GameState.L1_INTRO,
    GameState.TITLE,
  ]),
  [GameState.WIN]: Object.freeze([GameState.L1_INTRO, GameState.TITLE]),
  [GameState.LOSE]: Object.freeze([GameState.L1_INTRO, GameState.TITLE]),
});

/** Fixed simulation step: 60 Hz (16.6667 ms). */
export const FIXED_DT = 1 / 60;

/** Maximum real frame delta accepted (50 ms) to prevent jumps after tab switches. */
export const MAX_FRAME_DT = 0.05;

/** Spiral-of-death cap on fixed updates executed in a single rendered frame. */
export const MAX_STEPS_PER_FRAME = 5;

/** Transition lock durations (seconds) preventing accidental keystroke skips. */
export const LOCK_DURATIONS = Object.freeze({
  INTRO: 1.0,
  RESULT: 0.75,
  PAUSE: 0.18,
  PLAY_START: 0.12,
});

/** @param {string} state */
export function isPlayingState(state) {
  return state === GameState.PLAYING_L1 || state === GameState.PLAYING_L2;
}

/** @param {string} state */
export function isIntroState(state) {
  return state === GameState.L1_INTRO || state === GameState.L2_INTRO;
}

/**
 * Reusable strict finite state machine with atomic exit/entry hooks
 * and re-entrancy protection.
 */
export class GameStateMachine {
  /**
   * @param {Object} options
   * @param {string} options.initialState
   * @param {Record<string, readonly string[]>} options.transitions
   * @param {Record<string, { onEnter?: (ctx: Object) => void, onExit?: (ctx: Object) => void }>} [options.hooks={}]
   * @param {(from: string, to: string) => void} [options.onInvalidTransition]
   */
  constructor({ initialState, transitions, hooks = {}, onInvalidTransition }) {
    if (!transitions[initialState]) {
      throw new Error(`Invalid initial state: ${initialState}`);
    }

    this._current = initialState;
    this._transitions = transitions;
    this._hooks = hooks;
    this._onInvalid =
      onInvalidTransition ||
      ((from, to) => {
        console.warn(`[FSM] Rejected illegal transition: ${from} -> ${to}`);
      });

    this._transitioning = false;
    /** @type {Array<{ from: string, to: string }>} */
    this.history = [];
  }

  get current() {
    return this._current;
  }

  get isTransitioning() {
    return this._transitioning;
  }

  /**
   * Check whether moving from the current state to `nextState` is allowed.
   * @param {string} nextState
   * @returns {boolean}
   */
  canTransition(nextState) {
    const allowed = this._transitions[this._current];
    return Boolean(allowed && allowed.includes(nextState));
  }

  /**
   * Atomically execute `onExit(current)`, switch state, and execute `onEnter(nextState)`.
   * Rejects illegal transitions and re-entrant transitions mid-hook.
   * @param {string} nextState
   * @param {Object} [payload]
   * @returns {boolean} True if transition succeeded
   */
  transition(nextState, payload = undefined) {
    if (this._transitioning) {
      this._onInvalid(this._current, nextState);
      return false;
    }

    if (!this.canTransition(nextState)) {
      this._onInvalid(this._current, nextState);
      return false;
    }

    const from = this._current;
    const ctx = { from, to: nextState, payload };

    this._transitioning = true;
    try {
      this._hooks[from]?.onExit?.(ctx);
      this._current = nextState;
      this.history.push({ from, to: nextState });
      if (this.history.length > 24) this.history.shift();
      this._hooks[nextState]?.onEnter?.(ctx);
      return true;
    } finally {
      this._transitioning = false;
    }
  }

  /** Invoke the initial state's entry hook once during bootstrap. */
  bootstrap() {
    this._hooks[this._current]?.onEnter?.({ from: null, to: this._current, payload: undefined });
  }
}

export class GameEngine {
  /**
   * @param {Object} options
   * @param {import('./render.js').Renderer} options.renderer
   * @param {import('./audio.js').AudioManager} options.audio
   * @param {(phase: string, snapshot: Object) => void} [options.onStateChange]
   * @param {(hud: Object) => void} [options.onHudChange]
   * @param {(text: string) => void} [options.onStatus]
   * @param {(metrics: Object) => void} [options.onTelemetry]
   * @param {(lockInfo: { locked: boolean, remaining: number, duration: number, progress: number, phase: string }) => void} [options.onTransitionLock]
   */
  constructor({
    renderer,
    audio,
    onStateChange,
    onHudChange,
    onStatus,
    onTelemetry,
    onTransitionLock,
  }) {
    this.renderer = renderer;
    this.audio = audio;
    this.onStateChange = onStateChange || (() => {});
    this.onHudChange = onHudChange || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onTelemetry = onTelemetry || (() => {});
    this.onTransitionLock = onTransitionLock || (() => {});

    this.rafId = 0;
    this.lastTimestamp = 0;
    this.accumulator = 0;
    this.running = false;
    this.spawnTimer = 0;

    // Remembers which level was active before entering PAUSED.
    /** @type {string | null} */
    this._pausedFrom = null;

    // Deterministic timer scheduler advanced strictly by FIXED_DT.
    this._nextTimerId = 1;
    /** @type {Array<{ id: number, remaining: number, callback: () => void, repeat: number | null }>} */
    this._timers = [];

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
      phase: GameState.TITLE,
      time: 0,
      tick: 0,
      score: 0,
      lives: 3,
      level: 1,
      levelConfig: getLevelConfig(1),
      inputLocked: true,
      transitionLockDuration: 0,
      transitionLockRemaining: 0,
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

    this._fsm = new GameStateMachine({
      initialState: GameState.TITLE,
      transitions: VALID_TRANSITIONS,
      hooks: this._createStateHooks(),
    });
  }

  /** Read-only view of the FSM transition history. */
  get transitionHistory() {
    return this._fsm.history.slice();
  }

  /** Expose FSM capability check for UI/testing. */
  canTransition(nextState) {
    return this._fsm.canTransition(nextState);
  }

  /**
   * True only during active gameplay with transition locks cleared.
   * Blocks accidental movement during intros, pauses, and result screens.
   */
  isGameplayInputAllowed() {
    return (
      isPlayingState(this.state.phase) &&
      !this.state.inputLocked &&
      !this._fsm.isTransitioning
    );
  }

  /**
   * True when confirm/skip/retry screen actions are unlocked.
   */
  isScreenActionAllowed() {
    return this.state.transitionLockRemaining <= 0 && !this._fsm.isTransitioning;
  }

  /** @private — define clean entry/exit hooks for all 8 states */
  _createStateHooks() {
    return {
      [GameState.TITLE]: {
        onEnter: () => {
          this.state.phase = GameState.TITLE;
          this._pausedFrom = null;
          this.clearTimers();
          this.resetInput();
          this.state.entities = [];
          this.state.particles = [];
          this.state.popups = [];
          this.state.level = 1;
          this.state.levelConfig = getLevelConfig(1);
          this._engageLock(0, true);
          this.resetClock();
          this._emitState();
          this._emitHud();
          this._emitTelemetry();
        },
        onExit: () => {
          this.resetInput();
        },
      },

      [GameState.L1_INTRO]: {
        onEnter: () => {
          this.state.phase = GameState.L1_INTRO;
          this._pausedFrom = null;
          this.state.score = 0;
          this.state.level = 1;
          this.state.levelConfig = getLevelConfig(1);
          this.state.lives = this.state.levelConfig.startingLives;
          this._resetRound();
          this._engageLock(LOCK_DURATIONS.INTRO, true);
          this.resetClock();
          this._emitState();
          this._emitHud();
          this._emitTelemetry();
        },
        onExit: () => {
          this.resetInput();
        },
      },

      [GameState.PLAYING_L1]: {
        onEnter: ({ from }) => {
          this.state.phase = GameState.PLAYING_L1;
          this.state.level = 1;
          this.state.levelConfig = getLevelConfig(1);
          if (from === GameState.L1_INTRO) {
            this.spawnTimer = 0.45;
          }
          this._engageLock(LOCK_DURATIONS.PLAY_START, true);
          this.resetClock();
          this._emitState();
          this._emitHud();
          this._emitTelemetry();
        },
        onExit: () => {
          this.resetInput();
        },
      },

      [GameState.L2_INTRO]: {
        onEnter: () => {
          this.state.phase = GameState.L2_INTRO;
          this._pausedFrom = null;
          this.state.level = 2;
          this.state.levelConfig = getLevelConfig(2);
          this._resetRound();
          this.audio.playLevelComplete();
          this._engageLock(LOCK_DURATIONS.INTRO, true);
          this.resetClock();
          this._emitState();
          this._emitHud();
          this._emitTelemetry();
        },
        onExit: () => {
          this.resetInput();
        },
      },

      [GameState.PLAYING_L2]: {
        onEnter: ({ from }) => {
          this.state.phase = GameState.PLAYING_L2;
          this.state.level = 2;
          this.state.levelConfig = getLevelConfig(2);
          if (from === GameState.L2_INTRO) {
            this.spawnTimer = 0.4;
          }
          this._engageLock(LOCK_DURATIONS.PLAY_START, true);
          this.resetClock();
          this._emitState();
          this._emitHud();
          this._emitTelemetry();
        },
        onExit: () => {
          this.resetInput();
        },
      },

      [GameState.PAUSED]: {
        onEnter: ({ from }) => {
          this._pausedFrom = from;
          this.state.phase = GameState.PAUSED;
          this.resetInput();
          this._engageLock(LOCK_DURATIONS.PAUSE, true);
          this._emitState();
          this.onStatus(`PAUSED • FROM ${from}`);
        },
        onExit: () => {
          this.resetInput();
          this._pausedFrom = null;
          this.resetClock();
        },
      },

      [GameState.WIN]: {
        onEnter: () => {
          this.state.phase = GameState.WIN;
          this._pausedFrom = null;
          this.clearTimers();
          this.resetInput();
          this.audio.playLevelComplete();
          this._engageLock(LOCK_DURATIONS.RESULT, true);
          this._emitState();
          this._emitHud();
          this.onStatus('WIN • ALL SECTORS SECURED');
        },
        onExit: () => {
          this.resetInput();
        },
      },

      [GameState.LOSE]: {
        onEnter: () => {
          this.state.phase = GameState.LOSE;
          this._pausedFrom = null;
          this.clearTimers();
          this.resetInput();
          this.audio.playGameOver();
          this._engageLock(LOCK_DURATIONS.RESULT, true);
          this._emitState();
          this._emitHud();
          this.onStatus('LOSE • SIGNAL LOST');
        },
        onExit: () => {
          this.resetInput();
        },
      },
    };
  }

  /** @private */
  _engageLock(durationSec, lockInput) {
    this.state.transitionLockDuration = Math.max(0, durationSec);
    this.state.transitionLockRemaining = Math.max(0, durationSec);
    this.state.inputLocked = lockInput && durationSec > 0;
    this._emitTransitionLock();
  }

  /** @private */
  _emitTransitionLock() {
    const dur = this.state.transitionLockDuration;
    const rem = Math.max(0, this.state.transitionLockRemaining);
    const progress = dur > 0 ? Math.min(1, Math.max(0, 1 - rem / dur)) : 1;
    this.onTransitionLock({
      locked: rem > 0,
      remaining: rem,
      duration: dur,
      progress,
      phase: this.state.phase,
    });
  }

  /** Clear all held movement keys and pointer targets. */
  resetInput() {
    this.input.left = false;
    this.input.right = false;
    this.input.pointerX = null;
  }

  /** Start the fixed-timestep update loop and bootstrap the TITLE state. */
  start() {
    if (this.running) return;
    this.running = true;
    this._syncPlayerBounds();
    this._fsm.bootstrap();
    this.resetClock();

    const loop = (timestamp) => {
      if (!this.running) return;

      const rawDt = (timestamp - this.lastTimestamp) / 1000;
      this.lastTimestamp = timestamp;

      const safeRaw = Number.isFinite(rawDt) && rawDt > 0 ? rawDt : 0;
      if (safeRaw > MAX_FRAME_DT) {
        this._telemetry.clampedFrames += 1;
      }
      const clampedDt = Math.min(safeRaw, MAX_FRAME_DT);

      this.accumulator += clampedDt;

      let steps = 0;
      while (this.accumulator >= FIXED_DT && steps < MAX_STEPS_PER_FRAME) {
        this._tickTransitionLock(FIXED_DT);
        if (this.state.phase !== GameState.PAUSED) {
          this._fixedStep(FIXED_DT);
        }
        this.accumulator -= FIXED_DT;
        steps += 1;
        this._telemetry.tickCount += 1;
      }

      if (steps === MAX_STEPS_PER_FRAME && this.accumulator > FIXED_DT) {
        this.accumulator = 0;
      }

      const alpha = this.state.phase === GameState.PAUSED ? 1 : this.accumulator / FIXED_DT;
      this.renderer.render(this.state, alpha);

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

  /** Reset timing reference & accumulator to avoid catch-up bursts after pause/tab switch. */
  resetClock() {
    this.lastTimestamp = performance.now();
    this.accumulator = 0;
  }

  /** Resize canvas and keep player bounds aligned. */
  handleResize() {
    this.renderer.resize();
    this._syncPlayerBounds();
    this._emitTelemetry();
  }

  /**
   * Schedule a deterministic simulation timer driven strictly by FIXED_DT.
   * @param {number} durationSec
   * @param {() => void} callback
   * @param {Object} [opts]
   * @param {boolean} [opts.repeat=false]
   * @returns {number}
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

  /** @param {number} id */
  cancelTimer(id) {
    const idx = this._timers.findIndex((t) => t.id === id);
    if (idx !== -1) this._timers.splice(idx, 1);
  }

  /** Clear all active fixed-step timers. */
  clearTimers() {
    this._timers.length = 0;
  }

  // ---- Strict public state-transition actions ----

  /** Begin a new mission from TITLE, WIN, LOSE, or PAUSED (always enters L1_INTRO first). */
  startNewGame() {
    if (!this.isScreenActionAllowed()) return false;
    return this._fsm.transition(GameState.L1_INTRO);
  }

  /** Confirm deployment from L1_INTRO -> PLAYING_L1 or L2_INTRO -> PLAYING_L2. */
  confirmIntro() {
    if (!this.isScreenActionAllowed()) return false;
    if (this.state.phase === GameState.L1_INTRO) {
      return this._fsm.transition(GameState.PLAYING_L1);
    }
    if (this.state.phase === GameState.L2_INTRO) {
      return this._fsm.transition(GameState.PLAYING_L2);
    }
    return false;
  }

  /** Pause active gameplay (blocked during intros, result screens, and lock windows). */
  pause() {
    if (!isPlayingState(this.state.phase) || !this.isScreenActionAllowed()) return false;
    return this._fsm.transition(GameState.PAUSED);
  }

  /** Resume to the exact playing state that entered PAUSED. */
  resume() {
    if (this.state.phase !== GameState.PAUSED || !this.isScreenActionAllowed()) return false;
    const target = this._pausedFrom;
    if (!target || !isPlayingState(target)) return false;
    return this._fsm.transition(target);
  }

  /** Toggle pause/resume safely. */
  togglePause() {
    if (isPlayingState(this.state.phase)) {
      return this.pause();
    }
    if (this.state.phase === GameState.PAUSED) {
      return this.resume();
    }
    return false;
  }

  /** Return cleanly to TITLE (respecting result screen transition lock). */
  returnToTitle() {
    if (!this.isScreenActionAllowed()) return false;
    return this._fsm.transition(GameState.TITLE);
  }

  /** Direct transition helper for debugging/testing (still strictly validated). */
  transition(nextState, payload) {
    return this._fsm.transition(nextState, payload);
  }

  /**
   * Directional input handler — ignored whenever gameplay input is locked.
   * Releases are always honored so keys never stick.
   * @param {'left' | 'right'} dir
   * @param {boolean} pressed
   */
  setDirectionalInput(dir, pressed) {
    if (!pressed) {
      this.input[dir] = false;
      return;
    }
    if (!this.isGameplayInputAllowed()) return;
    this.input[dir] = true;
    this.input.pointerX = null;
  }

  /**
   * Pointer target in logical WORLD coordinates — ignored when gameplay input is locked.
   * @param {number | null} worldX
   */
  setPointerX(worldX) {
    if (!this.isGameplayInputAllowed()) return;
    this.input.pointerX = worldX;
  }

  /** @private */
  _resetRound() {
    this.clearTimers();
    this.state.entities = [];
    this.state.particles = [];
    this.state.popups = [];
    this.spawnTimer = 0.45;
    this.resetInput();
    this.state.player.x = WORLD.width / 2;
    this.state.player.prevX = WORLD.width / 2;
    this.state.player.vx = 0;
    this._syncPlayerBounds();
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

  /** @private — advance transition input lock deterministically even while paused */
  _tickTransitionLock(dt) {
    if (this.state.transitionLockRemaining <= 0) return;

    this.state.transitionLockRemaining = Math.max(0, this.state.transitionLockRemaining - dt);
    if (this.state.transitionLockRemaining <= 1e-9) {
      this.state.transitionLockRemaining = 0;
      if (isPlayingState(this.state.phase)) {
        this.state.inputLocked = false;
      }
    }
    this._emitTransitionLock();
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

    const playing = isPlayingState(this.state.phase);
    const bgSpeed = playing ? 1.15 : 0.45;
    this.renderer.updateBackground(dt, bgSpeed);

    this._updateParticles(dt);
    this._updatePopups(dt);

    if (!playing) {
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

    if (this.input.pointerX !== null && !this.state.inputLocked) {
      const target = Math.min(Math.max(this.input.pointerX, minX), maxX);
      const diff = target - p.x;
      p.vx = Math.max(-p.speed * 1.45, Math.min(p.speed * 1.45, diff * 12));
    } else if (!this.state.inputLocked) {
      const dir = (this.input.right ? 1 : 0) - (this.input.left ? 1 : 0);
      if (dir !== 0) {
        p.vx = dir * p.speed;
      } else {
        p.vx *= Math.pow(0.001, dt);
        if (Math.abs(p.vx) < 2) p.vx = 0;
      }
    } else {
      p.vx = 0;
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

      const hitX = Math.abs(entity.x - p.x) <= p.width * 0.52 + entity.radius * 0.65;
      const hitY = Math.abs(entity.y - p.y) <= p.height * 0.65 + entity.radius * 0.65;

      if (hitX && hitY) {
        this._handleCatch(entity);
        if (!isPlayingState(this.state.phase)) return;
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
        this._fsm.transition(GameState.LOSE);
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
      if (this.state.phase === GameState.PLAYING_L1) {
        this._fsm.transition(GameState.L2_INTRO);
      } else if (this.state.phase === GameState.PLAYING_L2) {
        this._fsm.transition(GameState.WIN);
      }
    }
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
  _emitState() {
    this.onStateChange(this.state.phase, {
      score: this.state.score,
      level: this.state.level,
      lives: this.state.lives,
      levelConfig: this.state.levelConfig,
      pausedFrom: this._pausedFrom,
      locked: this.state.transitionLockRemaining > 0,
    });
  }

  /** @private */
  _emitHud() {
    this.onHudChange({
      score: this.state.score,
      goal: this.state.levelConfig.targetScore,
      level: this.state.level,
      lives: this.state.lives,
      phase: this.state.phase,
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
      phase: this.state.phase,
      level: this.state.level,
      levelName: this.state.levelConfig.name,
    };

    this.onTelemetry(metrics);

    if (this.state.phase === GameState.PAUSED) {
      this.onStatus(`PAUSED • FROM ${this._pausedFrom || 'UNKNOWN'}`);
    } else if (isPlayingState(this.state.phase)) {
      this.onStatus(
        `${metrics.phase} • ${metrics.fps} FPS • ${metrics.fixedHz}Hz • ${metrics.dpr}x DPR`,
      );
    } else if (isIntroState(this.state.phase)) {
      this.onStatus(`${metrics.phase} • SECTOR ${metrics.level} BRIEFING`);
    } else {
      this.onStatus(
        `${metrics.phase} • ${metrics.worldWidth}×${metrics.worldHeight} • ${metrics.fixedHz}Hz`,
      );
    }
  }
}
