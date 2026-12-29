/**
 * engine.js
 * Strict finite state machine, deterministic fixed-timestep simulation loop,
 * delta-time clamping, transition input locking, typing-timer scheduler,
 * and entity pipeline for Astro Catcher (Phase 4).
 */

import { getLevelConfig, pickSpawnKind, pickValuableMetadata } from './levels.js';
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

/** Hard memory caps for transient FX arrays to prevent unbounded growth. */
export const FX_CAPS = Object.freeze({
  PARTICLES: 240,
  POPUPS: 24,
  BEAMS: 12,
  PULSES: 8,
});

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

/** Orbital defense commands accepted directly through the typing buffer. */
export const EVADE_COMMANDS = Object.freeze(['EVADE', 'REPEL']);

export const ABILITY_CONFIG = Object.freeze({
  REPULSOR_COOLDOWN: 2.2,
  REPULSOR_RADIUS: 290,
  REPULSOR_IMPULSE: 360,
  EVADE_COOLDOWN: 1.4,
  EVADE_RADIUS: 215,
  EVADE_IMPULSE: 270,
  EVADE_DASH_SPEED: 760,
  DEFLECT_BONUS: 5,
  DEFLECT_SAFE_SEC: 0.9,
  BEAM_DURATION: 0.4,
});

/** Medium-difficulty penalty tuning (readable, fair, non-punitive typos). */
export const PENALTY_CONFIG = Object.freeze({
  MAX_HULL: 100,
  SECTOR_REPAIR: 25,
  TYPO_COMBO_LOSS: 2,
  MISS_STAR_HULL: 15,
  MISS_COMET_HULL: 20,
  DEBRIS_HULL: 34,
  DEBRIS_INVULN_SEC: 1.0,
  SHAKE_TYPO: 4,
  SHAKE_MISS: 6.5,
  SHAKE_DEBRIS: 12,
  COMBO_STEP: 4,
  MAX_MULTIPLIER: 4,
});

/** @param {string} state */
export function isIntroState(state) {
  return state === GameState.L1_INTRO || state === GameState.L2_INTRO;
}

// ============================================================================
// Collision & Overlap Resolution Helpers (Phase 9)
// ============================================================================

/**
 * Circle-vs-circle overlap test.
 * @param {number} ax @param {number} ay @param {number} ar
 * @param {number} bx @param {number} by @param {number} br
 * @returns {boolean}
 */
export function circleVsCircle(ax, ay, ar, bx, by, br) {
  if (ar <= 0 || br <= 0) return false;
  const dx = ax - bx;
  const dy = ay - by;
  const rSum = ar + br;
  return dx * dx + dy * dy <= rSum * rSum;
}

/**
 * Swept circle-vs-circle test using relative motion from (ax0,ay0)->(ax1,ay1)
 * against (bx0,by0)->(bx1,by1). Prevents fast-moving objects from tunneling
 * through the Catcher craft.
 * @returns {boolean}
 */
export function sweptCircleVsCircle(ax0, ay0, ax1, ay1, ar, bx0, by0, bx1, by1, br) {
  if (ar <= 0 || br <= 0) return false;
  const rSum = ar + br;
  // Relative start and displacement of A in B's reference frame.
  const sx = ax0 - bx0;
  const sy = ay0 - by0;
  const rx = (ax1 - ax0) - (bx1 - bx0);
  const ry = (ay1 - ay0) - (by1 - by0);

  const lenSq = rx * rx + ry * ry;
  if (lenSq <= 1e-8) {
    return sx * sx + sy * sy <= rSum * rSum;
  }

  // Closest point on relative segment t in [0, 1] to origin (0, 0).
  const t = Math.max(0, Math.min(1, -(sx * rx + sy * ry) / lenSq));
  const cx = sx + rx * t;
  const cy = sy + ry * t;
  return cx * cx + cy * cy <= rSum * rSum;
}

/**
 * Circle-vs-AABB overlap test and minimum-translation-vector (MTV) resolution.
 * Pushes the circle cleanly outside the blocker AABB and reflects velocity.
 * @param {{ x: number, y: number, vx: number, vy: number, radius: number }} circle
 * @param {{ x: number, y: number, width: number, height: number, dir?: number, speed?: number }} box
 * @returns {boolean} True if overlap occurred and was resolved
 */
export function resolveCircleVsAABB(circle, box) {
  if (!circle || !box || circle.radius <= 0 || box.width <= 0 || box.height <= 0) {
    return false;
  }

  const hw = box.width * 0.5;
  const hh = box.height * 0.5;
  const minX = box.x - hw;
  const maxX = box.x + hw;
  const minY = box.y - hh;
  const maxY = box.y + hh;

  const closestX = Math.max(minX, Math.min(circle.x, maxX));
  const closestY = Math.max(minY, Math.min(circle.y, maxY));

  const dx = circle.x - closestX;
  const dy = circle.y - closestY;
  const distSq = dx * dx + dy * dy;
  const r = circle.radius;

  if (distSq >= r * r - 1e-6) {
    return false;
  }

  if (distSq > 1e-8) {
    const dist = Math.sqrt(distSq);
    const nx = dx / dist;
    const ny = dy / dist;
    const penetration = r - dist;
    circle.x += nx * penetration;
    circle.y += ny * penetration;

    const vn = circle.vx * nx + circle.vy * ny;
    if (vn < 0) {
      circle.vx -= 1.85 * vn * nx;
      circle.vy -= 1.85 * vn * ny;
    }
  } else {
    // Circle center is inside AABB: push out along shallowest axis.
    const leftPen = circle.x - minX;
    const rightPen = maxX - circle.x;
    const topPen = circle.y - minY;
    const bottomPen = maxY - circle.y;
    const minPen = Math.min(leftPen, rightPen, topPen, bottomPen);

    if (minPen === topPen) {
      circle.y = minY - r;
      circle.vy = -Math.abs(circle.vy);
    } else if (minPen === bottomPen) {
      circle.y = maxY + r;
      circle.vy = Math.abs(circle.vy);
    } else if (minPen === leftPen) {
      circle.x = minX - r;
      circle.vx = -Math.abs(circle.vx);
    } else {
      circle.x = maxX + r;
      circle.vx = Math.abs(circle.vx);
    }
  }

  return true;
}

/**
 * Sub-stepped swept circle-vs-AABB resolution so fast-moving objects cannot
 * tunnel through thin moving blockers.
 * @param {{ x: number, y: number, prevX?: number, prevY?: number, vx: number, vy: number, radius: number }} circle
 * @param {{ x: number, y: number, width: number, height: number }} box
 * @returns {boolean} True if collision occurred
 */
export function sweptCircleVsAABB(circle, box) {
  const x0 = Number.isFinite(circle.prevX) ? circle.prevX : circle.x;
  const y0 = Number.isFinite(circle.prevY) ? circle.prevY : circle.y;
  const x1 = circle.x;
  const y1 = circle.y;

  const dist = Math.hypot(x1 - x0, y1 - y0);
  const stepSize = Math.max(4, circle.radius * 0.5);
  const steps = Math.max(1, Math.min(8, Math.ceil(dist / stepSize)));

  if (steps === 1) {
    return resolveCircleVsAABB(circle, box);
  }

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    circle.x = x0 + (x1 - x0) * t;
    circle.y = y0 + (y1 - y0) * t;
    if (resolveCircleVsAABB(circle, box)) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Structured Entity Schemas & Factories (Phase 5)
// ============================================================================

/**
 * @typedef {Object} Catcher
 * @property {number} x
 * @property {number} y
 * @property {number} vx
 * @property {number} vy
 * @property {number} radius
 * @property {string | null} activeTargetID
 * @property {number} prevX
 * @property {number} prevY
 * @property {number} width
 * @property {number} height
 * @property {number} speed
 */

/**
 * @typedef {Object} ValuableObject
 * @property {string} id
 * @property {'star' | 'comet'} kind
 * @property {string} label
 * @property {string} promptText
 * @property {number} value
 * @property {number} speed
 * @property {number} ttl
 * @property {number} maxTtl
 * @property {number} x
 * @property {number} y
 * @property {number} prevX
 * @property {number} prevY
 * @property {number} vx
 * @property {number} vy
 * @property {number} radius
 * @property {number} rotation
 * @property {number} prevRotation
 * @property {number} spin
 * @property {boolean} deflected
 * @property {number} deflectedTimer
 */

/**
 * @typedef {Object} Debris
 * @property {string} id
 * @property {'hazard'} kind
 * @property {number} x
 * @property {number} y
 * @property {number} prevX
 * @property {number} prevY
 * @property {number} vx
 * @property {number} vy
 * @property {number} radius
 * @property {number} rotation
 * @property {number} prevRotation
 * @property {number} spin
 * @property {boolean} deflected
 * @property {number} deflectedTimer
 */

/**
 * @typedef {Object} MovingBlocker
 * @property {string} id
 * @property {number} lane
 * @property {number} speed
 * @property {number} width
 * @property {number} height
 * @property {{ minX: number, maxX: number }} patrolBounds
 * @property {number} x
 * @property {number} y
 * @property {number} prevX
 * @property {number} prevY
 * @property {1 | -1} dir
 */

/**
 * @typedef {Object} HudState
 * @property {number} score
 * @property {number} goal
 * @property {number} level
 * @property {number} lives
 * @property {number} hull
 * @property {number} maxHull
 * @property {number} combo
 * @property {number} bestCombo
 * @property {number} comboMultiplier
 * @property {number | null} timeRemaining
 * @property {string} phase
 * @property {string | null} activeTargetID
 * @property {string} activeTargetLabel
 * @property {string} activePrompt
 * @property {string} typingBuffer
 * @property {boolean} bufferLocked
 * @property {boolean} manualFocus
 * @property {string | null} activeCommand
 * @property {number} repulsorCooldown
 * @property {number} evadeCooldown
 * @property {string} lastKeyStatus
 * @property {number} valuableCount
 * @property {number} debrisCount
 * @property {number} blockerCount
 */

/** Default vertical world Y positions for blocker patrol lanes. */
export const BLOCKER_LANES = Object.freeze({
  1: 210,
  2: 340,
  3: 430,
});

/**
 * Build a validated Catcher craft entity.
 * @param {Partial<Catcher>} [overrides={}]
 * @returns {Catcher}
 */
export function createCatcher(overrides = {}) {
  const x = Number.isFinite(overrides.x) ? overrides.x : WORLD.width / 2;
  const y = Number.isFinite(overrides.y) ? overrides.y : WORLD.height - 62;
  return {
    x,
    y,
    vx: Number.isFinite(overrides.vx) ? overrides.vx : 0,
    vy: Number.isFinite(overrides.vy) ? overrides.vy : 0,
    radius: Number.isFinite(overrides.radius) ? overrides.radius : 34,
    activeTargetID: overrides.activeTargetID ?? null,
    prevX: x,
    prevY: y,
    width: Number.isFinite(overrides.width) ? overrides.width : 96,
    height: Number.isFinite(overrides.height) ? overrides.height : 28,
    speed: Number.isFinite(overrides.speed) ? overrides.speed : 580,
  };
}

/**
 * Build a validated Valuable Space Object entity.
 * @param {Partial<ValuableObject> & { id: string }} data
 * @returns {ValuableObject}
 */
export function createValuableObject(data) {
  const kind = data.kind === 'comet' ? 'comet' : 'star';
  const speed = Number.isFinite(data.speed) ? Math.max(0, data.speed) : 160;
  const ttl = Number.isFinite(data.ttl) ? Math.max(0.1, data.ttl) : 8;
  const x = Number.isFinite(data.x) ? data.x : WORLD.width / 2;
  const y = Number.isFinite(data.y) ? data.y : -30;
  const rotation = Number.isFinite(data.rotation) ? data.rotation : 0;
  return {
    id: String(data.id),
    kind,
    label: data.label ? String(data.label) : kind === 'comet' ? 'COMET' : 'STAR',
    promptText: data.promptText ? String(data.promptText) : 'ORBIT',
    value: Number.isFinite(data.value) ? data.value : kind === 'comet' ? 25 : 10,
    speed,
    ttl,
    maxTtl: Number.isFinite(data.maxTtl) ? Math.max(ttl, data.maxTtl) : ttl,
    x,
    y,
    prevX: x,
    prevY: y,
    vx: Number.isFinite(data.vx) ? data.vx : 0,
    vy: Number.isFinite(data.vy) ? data.vy : speed,
    radius: Number.isFinite(data.radius) ? data.radius : kind === 'comet' ? 13 : 14,
    rotation,
    prevRotation: rotation,
    spin: Number.isFinite(data.spin) ? data.spin : 0,
  };
}

/**
 * Build a validated Debris entity.
 * @param {Partial<Debris> & { id?: string }} data
 * @returns {Debris}
 */
export function createDebris(data = {}) {
  const x = Number.isFinite(data.x) ? data.x : WORLD.width / 2;
  const y = Number.isFinite(data.y) ? data.y : -34;
  const rotation = Number.isFinite(data.rotation) ? data.rotation : 0;
  return {
    id: data.id ? String(data.id) : 'DEB-0',
    kind: 'hazard',
    x,
    y,
    prevX: x,
    prevY: y,
    vx: Number.isFinite(data.vx) ? data.vx : 0,
    vy: Number.isFinite(data.vy) ? data.vy : 180,
    radius: Number.isFinite(data.radius) ? data.radius : 17,
    rotation,
    prevRotation: rotation,
    spin: Number.isFinite(data.spin) ? data.spin : 1.2,
    deflected: Boolean(data.deflected),
    deflectedTimer: Number.isFinite(data.deflectedTimer) ? data.deflectedTimer : 0,
  };
}

/**
 * Build a validated Moving Blocker entity bound to a patrol lane.
 * @param {Partial<MovingBlocker> & { id?: string, patrolBounds: { minX: number, maxX: number } }} data
 * @returns {MovingBlocker}
 */
export function createBlocker(data) {
  const lane = Number.isFinite(data.lane) ? Math.max(1, Math.floor(data.lane)) : 1;
  const width = Number.isFinite(data.width) ? Math.max(24, data.width) : 112;
  const height = Number.isFinite(data.height) ? Math.max(8, data.height) : 16;
  const minX = Math.max(width / 2 + 12, data.patrolBounds?.minX ?? 120);
  const maxX = Math.min(WORLD.width - width / 2 - 12, data.patrolBounds?.maxX ?? WORLD.width - 120);
  const safeMin = Math.min(minX, maxX);
  const safeMax = Math.max(minX, maxX);
  const dir = data.dir === -1 ? -1 : lane % 2 === 0 ? -1 : 1;
  const x = Number.isFinite(data.x)
    ? Math.min(Math.max(data.x, safeMin), safeMax)
    : dir === 1
      ? safeMin
      : safeMax;
  const y = Number.isFinite(data.y) ? data.y : (BLOCKER_LANES[lane] ?? 210);
  return {
    id: data.id ? String(data.id) : `BLK-${lane}`,
    lane,
    speed: Number.isFinite(data.speed) ? Math.max(0, data.speed) : 100,
    width,
    height,
    patrolBounds: { minX: safeMin, maxX: safeMax },
    x,
    y,
    prevX: x,
    prevY: y,
    dir,
  };
}

/**
 * Build a normalized HUD tracking snapshot.
 * @param {Partial<HudState>} [overrides={}]
 * @returns {HudState}
 */
export function createHudState(overrides = {}) {
  return {
    score: overrides.score ?? 0,
    goal: overrides.goal ?? 100,
    level: overrides.level ?? 1,
    lives: overrides.lives ?? 3,
    hull: overrides.hull ?? PENALTY_CONFIG.MAX_HULL,
    maxHull: overrides.maxHull ?? PENALTY_CONFIG.MAX_HULL,
    combo: overrides.combo ?? 0,
    bestCombo: overrides.bestCombo ?? 0,
    comboMultiplier: overrides.comboMultiplier ?? 1,
    timeRemaining: overrides.timeRemaining ?? null,
    phase: overrides.phase ?? GameState.TITLE,
    activeTargetID: overrides.activeTargetID ?? null,
    activeTargetLabel: overrides.activeTargetLabel ?? '',
    activePrompt: overrides.activePrompt ?? '',
    typingBuffer: overrides.typingBuffer ?? '',
    bufferLocked: Boolean(overrides.bufferLocked),
    manualFocus: Boolean(overrides.manualFocus),
    activeCommand: overrides.activeCommand ?? null,
    repulsorCooldown: Number.isFinite(overrides.repulsorCooldown) ? overrides.repulsorCooldown : 0,
    evadeCooldown: Number.isFinite(overrides.evadeCooldown) ? overrides.evadeCooldown : 0,
    lastKeyStatus: overrides.lastKeyStatus ?? 'idle',
    valuableCount: overrides.valuableCount ?? 0,
    debrisCount: overrides.debrisCount ?? 0,
    blockerCount: overrides.blockerCount ?? 0,
  };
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

    // Monotonic ID counters for spawned entities.
    this._nextValuableSeq = 1;
    this._nextDebrisSeq = 1;
    this._lastHudSignature = '';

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

    const level1 = getLevelConfig(1);
    this.state = {
      phase: GameState.TITLE,
      time: 0,
      tick: 0,
      score: 0,
      lives: level1.startingLives,
      hull: PENALTY_CONFIG.MAX_HULL,
      maxHull: PENALTY_CONFIG.MAX_HULL,
      combo: 0,
      bestCombo: 0,
      objectsCaught: 0,
      correctKeystrokes: 0,
      totalKeystrokes: 0,
      failureReason: '',
      invulnTimer: 0,
      damageFlashTimer: 0,
      damageFlashDuration: 0,
      damageFlashColor: '#ef4444',
      shake: { x: 0, y: 0, dirX: 0, dirY: 0, intensity: 0, timer: 0, duration: 0 },
      level: 1,
      levelConfig: level1,
      timeRemaining: null,
      inputLocked: true,
      transitionLockDuration: 0,
      transitionLockRemaining: 0,
      debugMode: false,
      debugHitboxes: false,
      player: createCatcher({ x: WORLD.width / 2, y: WORLD.height - 62 }),
      typingBuffer: '',
      bufferLocked: false,
      manualFocusID: null,
      activeCommand: null,
      repulsorCooldown: 0,
      evadeCooldown: 0,
      lastKeyStatus: 'idle',
      keyFeedbackTimer: 0,
      /** @type {ValuableObject[]} */
      valuables: [],
      /** @type {Debris[]} */
      debris: [],
      /** @type {MovingBlocker[]} */
      blockers: [],
      beams: [],
      pulses: [],
      particles: [],
      popups: [],
      hud: createHudState({ goal: level1.targetScore, lives: level1.startingLives }),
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
          this.resetInput({ clearBuffer: true });
          this.state.valuables = [];
          this.state.debris = [];
          this.state.blockers = [];
          this.state.beams = [];
          this.state.pulses = [];
          this.state.particles = [];
          this.state.popups = [];
          this.state.player.activeTargetID = null;
          this.state.level = 1;
          this.state.levelConfig = getLevelConfig(1);
          this._engageLock(0, true);
          this.resetClock();
          this._emitState();
          this._emitHud(true);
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
          this.state.timeRemaining = null;
          this.state.hull = PENALTY_CONFIG.MAX_HULL;
          this.state.lives = this.state.levelConfig.startingLives;
          this.state.combo = 0;
          this.state.bestCombo = 0;
          this.state.objectsCaught = 0;
          this.state.correctKeystrokes = 0;
          this.state.totalKeystrokes = 0;
          this.state.failureReason = '';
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
          this.state.timeRemaining = this.state.levelConfig.timeLimit ?? 65;
          // Reward clearing Sector 1 with a fair +25 hull repair.
          this.state.hull = Math.min(PENALTY_CONFIG.MAX_HULL, this.state.hull + PENALTY_CONFIG.SECTOR_REPAIR);
          this.state.lives = Math.max(1, Math.ceil((this.state.hull / PENALTY_CONFIG.MAX_HULL) * 3));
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
          this.state.timeRemaining = this.state.levelConfig.timeLimit ?? 65;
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
          this.resetInput({ clearBuffer: true });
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
          this.resetInput({ clearBuffer: true });
          this.audio.playGameOver();
          this._engageLock(LOCK_DURATIONS.RESULT, true);
          this._emitState();
          this._emitHud();
          this.onStatus(`LOSE • ${this.state.failureReason || 'SIGNAL LOST'}`);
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

  /** Clear all held movement keys and pointer targets. Optionally clear typing buffer. */
  resetInput({ clearBuffer = false } = {}) {
    this.input.left = false;
    this.input.right = false;
    this.input.pointerX = null;
    if (clearBuffer) {
      this._resetTypingState();
    }
  }

  /** @private */
  _resetTypingState() {
    this.state.typingBuffer = '';
    this.state.bufferLocked = false;
    this.state.manualFocusID = null;
    this.state.activeCommand = null;
    this.state.lastKeyStatus = 'idle';
    this.state.keyFeedbackTimer = 0;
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
    this.state.time = 0;
    this.state.tick = 0;
    this._nextValuableSeq = 1;
    this._nextDebrisSeq = 1;
    this._lastHudSignature = '';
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

  /**
   * Unconditionally pause active gameplay when the browser tab loses focus/visibility,
   * bypassing transition locks so background tabs never keep ticking.
   */
  forcePause() {
    this.resetInput();
    if (!isPlayingState(this.state.phase)) return false;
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

  // ---- Developer & Verification Harness (Phase 19) ----

  toggleDebug() {
    this.state.debugMode = !this.state.debugMode;
    this._emitTelemetry();
    return this.state.debugMode;
  }

  toggleHitboxes() {
    this.state.debugHitboxes = !this.state.debugHitboxes;
    return this.state.debugHitboxes;
  }

  debugSimulateL1Win() {
    this.state.level = 1;
    this.state.levelConfig = getLevelConfig(1);
    this.state.score = this.state.levelConfig.targetScore;
    if (this.state.phase !== GameState.PLAYING_L1) {
      this._fsm._current = GameState.PLAYING_L1;
    }
    return this._fsm.transition(GameState.L2_INTRO);
  }

  debugSimulateL2Win() {
    this.state.level = 2;
    this.state.levelConfig = getLevelConfig(2);
    this.state.score = this.state.levelConfig.targetScore;
    if (this.state.phase !== GameState.PLAYING_L2) {
      this._fsm._current = GameState.PLAYING_L2;
    }
    return this._fsm.transition(GameState.WIN);
  }

  debugSimulateLoseHull() {
    this.state.hull = 0;
    this.state.lives = 0;
    this.state.failureReason = 'Hull Depleted';
    if (!isPlayingState(this.state.phase)) {
      this._fsm._current = GameState.PLAYING_L1;
    }
    return this._fsm.transition(GameState.LOSE);
  }

  debugSimulateLoseTime() {
    this.state.level = 2;
    this.state.levelConfig = getLevelConfig(2);
    this.state.timeRemaining = 0;
    this.state.failureReason = 'Time Expired';
    if (!isPlayingState(this.state.phase)) {
      this._fsm._current = GameState.PLAYING_L2;
    }
    return this._fsm.transition(GameState.LOSE);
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

  /**
   * Handle a single typed character: normalize to uppercase, match valuable prompts
   * OR evade/repulsor commands, snap tracker beam on collection, and deflect debris on evade.
   * @param {string} rawChar
   * @returns {'hit' | 'complete' | 'miss' | 'ignored'}
   */
  handleTypeChar(rawChar) {
    if (!this.isGameplayInputAllowed()) return 'ignored';
    const ch = String(rawChar || '').toUpperCase();
    if (!/^[A-Z0-9]$/.test(ch)) return 'ignored';

    const candidate = this.state.typingBuffer + ch;
    const p = this.state.player;
    this.state.totalKeystrokes += 1;

    // 1. Check orbital evade/repulsor commands (EVADE / REPEL).
    const matchedCommand = EVADE_COMMANDS.find((cmd) => cmd.startsWith(candidate));
    if (matchedCommand) {
      this.state.activeCommand = matchedCommand;
      this.state.manualFocusID = null;
      this.state.typingBuffer = candidate;
      this.state.bufferLocked = true;
      this.state.lastKeyStatus = 'hit';
      this.state.keyFeedbackTimer = 0.16;

      if (candidate === matchedCommand) {
        this.state.correctKeystrokes += 1;
        this._resetTypingState();
        this.state.lastKeyStatus = 'complete';
        this.state.keyFeedbackTimer = 0.22;
        if (matchedCommand === 'EVADE') {
          this.triggerEvade();
        } else {
          this.triggerRepulsor();
        }
        this._emitHud(true);
        return 'complete';
      }

      this.state.correctKeystrokes += 1;
      this.audio.playTypeKey();
      this._emitHud(true);
      return 'hit';
    }

    // Clear command lock if player pivoted cleanly to a valuable prompt.
    this.state.activeCommand = null;

    // 2. Prefer keeping lock on active target if candidate still matches its prefix.
    let target = p.activeTargetID
      ? this.state.valuables.find((v) => v.id === p.activeTargetID)
      : null;

    const activeMatches =
      target && target.promptText.toUpperCase().startsWith(candidate);

    if (!activeMatches) {
      // 3. Auto-lock onto the closest matching valuable object (tie-break by lowest TTL).
      target = this._findClosestMatchingValuable(candidate);
      if (!target) {
        this._applyWrongKeyPenalty();
        return 'miss';
      }
      this.state.manualFocusID = null;
    }

    p.activeTargetID = target.id;
    this.state.typingBuffer = candidate;
    this.state.bufferLocked = true;
    this.state.lastKeyStatus = 'hit';
    this.state.keyFeedbackTimer = 0.16;

    // 4. Exact prompt completion snaps the Catcher's tracker beam to collect & score!
    if (candidate === target.promptText.toUpperCase()) {
      this.state.correctKeystrokes += 1;
      this._resetTypingState();
      this.state.lastKeyStatus = 'complete';
      this.state.keyFeedbackTimer = 0.22;
      p.activeTargetID = null;
      this._removeValuableById(target.id);
      this._spawnTrackerBeam(target);
      this.audio.playTrackerBeam?.();
      this._handleValuableCatch(target);
      this._syncActiveTarget();
      this._emitHud(true);
      return 'complete';
    }

    this.state.correctKeystrokes += 1;
    this.audio.playTypeKey();
    this._emitHud(true);
    return 'hit';
  }

  /**
   * Fire an orbital repulsor wave deflecting nearby debris strongly away from the craft.
   * Can be triggered by typing `REPEL`, pressing Space, or clicking the HUD chip.
   * @returns {boolean} True if fired
   */
  triggerRepulsor() {
    if (!this.isGameplayInputAllowed()) return false;
    if (this.state.repulsorCooldown > 0) {
      this._spawnPopup(this.state.player.x, this.state.player.y - 34, 'RECHARGING', '#f59e0b');
      this.audio.playTypeError();
      return false;
    }

    this.state.repulsorCooldown = ABILITY_CONFIG.REPULSOR_COOLDOWN;
    const deflected = this._emitRepulsorWave({
      radius: ABILITY_CONFIG.REPULSOR_RADIUS,
      impulse: ABILITY_CONFIG.REPULSOR_IMPULSE,
      upwardBias: 0.72,
      color: '#22d3ee',
      label: 'REPULSOR',
    });
    this.audio.playRepulsor?.(deflected);
    this._emitHud(true);
    return true;
  }

  /**
   * Execute an evade dodge impulse away from the nearest debris threat + local deflection.
   * Triggered by typing `EVADE`.
   * @returns {boolean} True if executed
   */
  triggerEvade() {
    if (!this.isGameplayInputAllowed()) return false;
    if (this.state.evadeCooldown > 0) {
      this._spawnPopup(this.state.player.x, this.state.player.y - 34, 'EVADE CD', '#f59e0b');
      this.audio.playTypeError();
      return false;
    }

    const p = this.state.player;
    this.state.evadeCooldown = ABILITY_CONFIG.EVADE_COOLDOWN;

    // Pick lateral dodge direction away from the closest debris (or toward center if none).
    let dodgeDir = p.x > WORLD.width / 2 ? -1 : 1;
    let nearest = null;
    let bestDistSq = Infinity;
    for (const deb of this.state.debris) {
      const dx = deb.x - p.x;
      const dy = deb.y - p.y;
      const distSq = dx * dx + dy * dy;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        nearest = deb;
      }
    }
    if (nearest) {
      const away = p.x - nearest.x;
      if (Math.abs(away) > 10) {
        dodgeDir = away > 0 ? 1 : -1;
      } else {
        dodgeDir = p.x > WORLD.width / 2 ? -1 : 1;
      }
    }

    // Apply crisp evade dash velocity & clear stale pointer pull so dodge feels snappy.
    this.input.pointerX = null;
    p.vx = dodgeDir * ABILITY_CONFIG.EVADE_DASH_SPEED;
    this._spawnBurst(p.x, p.y, '#a5f3fc', 8);

    const deflected = this._emitRepulsorWave({
      radius: ABILITY_CONFIG.EVADE_RADIUS,
      impulse: ABILITY_CONFIG.EVADE_IMPULSE,
      upwardBias: 0.55,
      color: '#fbbf24',
      label: 'EVADE',
    });
    this.audio.playRepulsor?.(deflected);
    this._emitHud(true);
    return true;
  }

  /** @private — deflect all nearby debris radially away from the Catcher's path */
  _emitRepulsorWave({ radius, impulse, upwardBias, color, label }) {
    const p = this.state.player;
    this.state.pulses.push({
      x: p.x,
      y: p.y - 6,
      radius: 18,
      maxRadius: radius,
      life: 0.36,
      maxLife: 0.36,
      color,
    });

    let deflectedCount = 0;
    for (const deb of this.state.debris) {
      const dx = deb.x - p.x;
      const dy = deb.y - p.y;
      const dist = Math.hypot(dx, dy);
      if (dist > radius) continue;

      // Guarantee strong sideways deflection away from the craft path.
      let dirX = Math.abs(dx) > 16 ? Math.sign(dx) : p.x > WORLD.width / 2 ? -1 : 1;
      const falloff = 1 - Math.min(0.55, dist / (radius * 1.4));
      deb.vx = dirX * impulse * (0.75 + 0.45 * falloff);
      deb.vy = Math.min(deb.vy, -impulse * upwardBias * (0.7 + 0.3 * falloff));
      deb.spin = dirX * Math.max(4, Math.abs(deb.spin) + 4.5);
      deb.deflected = true;
      deb.deflectedTimer = ABILITY_CONFIG.DEFLECT_SAFE_SEC;

      deflectedCount += 1;
      this.state.score += ABILITY_CONFIG.DEFLECT_BONUS;
      this._spawnBurst(deb.x, deb.y, '#22d3ee', 6);
      this._spawnPopup(deb.x, deb.y - 14, `DEFLECT +${ABILITY_CONFIG.DEFLECT_BONUS}`, '#a5f3fc');
    }

    if (deflectedCount === 0) {
      this._spawnPopup(p.x, p.y - 34, label, color);
    }

    if (this.state.score >= this.state.levelConfig.targetScore) {
      if (this.state.phase === GameState.PLAYING_L1) {
        this._fsm.transition(GameState.L2_INTRO);
      } else if (this.state.phase === GameState.PLAYING_L2) {
        this._fsm.transition(GameState.WIN);
      }
    }

    return deflectedCount;
  }

  /** @private — snap luminous energy tracker beam from Catcher to collected target */
  _spawnTrackerBeam(item) {
    const p = this.state.player;
    const fromX = p.x;
    const fromY = p.y - p.height * 0.35;
    const color = item.kind === 'comet' ? '#22d3ee' : '#fbbf24';

    this.state.beams.push({
      id: item.id,
      fromX,
      fromY,
      toX: item.x,
      toY: item.y,
      color,
      life: ABILITY_CONFIG.BEAM_DURATION,
      maxLife: ABILITY_CONFIG.BEAM_DURATION,
      kind: item.kind,
      promptText: item.promptText,
    });

    // Spawn glowing trail sparks along the tractor beam vector.
    const sparkCount = 10;
    for (let i = 1; i <= sparkCount; i++) {
      const t = i / (sparkCount + 1);
      const sx = fromX + (item.x - fromX) * t + (Math.random() - 0.5) * 10;
      const sy = fromY + (item.y - fromY) * t + (Math.random() - 0.5) * 10;
      const life = 0.22 + Math.random() * 0.2;
      this.state.particles.push({
        x: sx,
        y: sy,
        prevX: sx,
        prevY: sy,
        vx: (Math.random() - 0.5) * 45,
        vy: (Math.random() - 0.5) * 45,
        size: 1.8 + Math.random() * 2.2,
        color: i % 2 === 0 ? '#ffffff' : color,
        life,
        maxLife: life,
      });
    }
  }

  /**
   * Remove the last character from the active typing buffer and re-evaluate lock.
   * @returns {boolean} True if buffer changed
   */
  handleBackspace() {
    if (!this.isGameplayInputAllowed()) return false;
    if (this.state.typingBuffer.length === 0) return false;

    this.state.typingBuffer = this.state.typingBuffer.slice(0, -1);
    this.state.lastKeyStatus = 'clear';
    this.state.keyFeedbackTimer = 0.14;

    if (this.state.typingBuffer.length === 0) {
      this.state.activeCommand = null;
      this.state.bufferLocked = this.state.manualFocusID !== null;
      if (!this.state.bufferLocked) {
        this._syncActiveTarget();
      }
    } else if (this.state.activeCommand && this.state.activeCommand.startsWith(this.state.typingBuffer)) {
      // Remain locked on EVADE / REPEL command prefix.
    } else {
      this.state.activeCommand = null;
      const current = this.state.player.activeTargetID
        ? this.state.valuables.find((v) => v.id === this.state.player.activeTargetID)
        : null;
      if (!current || !current.promptText.toUpperCase().startsWith(this.state.typingBuffer)) {
        const best = this._findClosestMatchingValuable(this.state.typingBuffer);
        this.state.player.activeTargetID = best ? best.id : null;
        this.state.manualFocusID = null;
      }
    }

    this.audio.playTypeClear();
    this._emitHud(true);
    return true;
  }

  /**
   * Clear the active typing buffer and any active manual focus lock.
   * Returns true if something was cleared (so ESC only pauses when buffer is already clear).
   * @returns {boolean}
   */
  clearTypingBuffer() {
    const hadState =
      this.state.typingBuffer.length > 0 ||
      this.state.bufferLocked ||
      this.state.manualFocusID !== null ||
      this.state.activeCommand !== null;
    if (!hadState) return false;

    this.state.typingBuffer = '';
    this.state.bufferLocked = false;
    this.state.manualFocusID = null;
    this.state.activeCommand = null;
    this.state.lastKeyStatus = 'clear';
    this.state.keyFeedbackTimer = 0.16;
    this._syncActiveTarget();
    this.audio.playTypeClear();
    this._emitHud(true);
    return true;
  }

  /**
   * Focus a specific valuable object clicked with the mouse/touch pointer.
   * @param {number} worldX
   * @param {number} worldY
   * @returns {boolean} True if a valuable object was focused
   */
  focusObjectAt(worldX, worldY) {
    if (!this.isGameplayInputAllowed()) return false;

    let closest = null;
    let bestDistSq = Infinity;

    for (const item of this.state.valuables) {
      const hitRadius = item.radius + 28;
      const dx = worldX - item.x;
      const dy = worldY - item.y;
      const distSq = dx * dx + dy * dy;
      if (distSq <= hitRadius * hitRadius && distSq < bestDistSq) {
        bestDistSq = distSq;
        closest = item;
      }
    }

    if (!closest) return false;

    this.state.player.activeTargetID = closest.id;
    this.state.manualFocusID = closest.id;
    this.state.activeCommand = null;
    // Preserve buffer if it is still a valid prefix of the clicked object; otherwise reset it.
    if (
      this.state.typingBuffer.length > 0 &&
      !closest.promptText.toUpperCase().startsWith(this.state.typingBuffer)
    ) {
      this.state.typingBuffer = '';
    }
    this.state.bufferLocked = true;
    this.state.lastKeyStatus = 'hit';
    this.state.keyFeedbackTimer = 0.16;
    this._spawnBurst(closest.x, closest.y, closest.kind === 'comet' ? '#22d3ee' : '#fbbf24', 5);
    this.audio.playTargetFocus();
    this._emitHud(true);
    return true;
  }

  /** @private */
  _removeValuableById(id) {
    const idx = this.state.valuables.findIndex((v) => v.id === id);
    if (idx !== -1) this.state.valuables.splice(idx, 1);
  }

  /** @private — closest matching prompt to the Catcher craft (tie-break by lowest TTL) */
  _findClosestMatchingValuable(prefixUpper) {
    const p = this.state.player;
    let best = null;
    let bestDistSq = Infinity;

    for (const item of this.state.valuables) {
      if (!item.promptText.toUpperCase().startsWith(prefixUpper)) continue;
      const dx = item.x - p.x;
      const dy = item.y - p.y;
      const distSq = dx * dx + dy * dy;
      if (
        !best ||
        distSq < bestDistSq - 1 ||
        (Math.abs(distSq - bestDistSq) <= 1 && item.ttl < best.ttl)
      ) {
        best = item;
        bestDistSq = distSq;
      }
    }
    return best;
  }

  /** @private */
  _resetRound() {
    this.clearTimers();
    this.state.valuables = [];
    this.state.debris = [];
    this.state.beams = [];
    this.state.pulses = [];
    this.state.particles = [];
    this.state.popups = [];
    this.state.repulsorCooldown = 0;
    this.state.evadeCooldown = 0;
    this.state.invulnTimer = 0;
    this.state.damageFlashTimer = 0;
    this.state.damageFlashDuration = 0;
    this.state.shake = { x: 0, y: 0, dirX: 0, dirY: 0, intensity: 0, timer: 0, duration: 0 };
    this.state.blockers = (this.state.levelConfig.blockers || []).map((spec, idx) =>
      createBlocker({
        id: `BLK-${this.state.level}-${idx + 1}`,
        lane: spec.lane,
        speed: spec.speed,
        width: spec.width,
        height: spec.height,
        patrolBounds: spec.patrolBounds,
      }),
    );
    this.spawnTimer = 0.45;
    this.resetInput({ clearBuffer: true });
    this.state.player.x = WORLD.width / 2;
    this.state.player.prevX = WORLD.width / 2;
    this.state.player.vx = 0;
    this.state.player.vy = 0;
    this.state.player.activeTargetID = null;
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

    for (const v of this.state.valuables) {
      v.prevX = v.x;
      v.prevY = v.y;
      v.prevRotation = v.rotation;
    }

    for (const d of this.state.debris) {
      d.prevX = d.x;
      d.prevY = d.y;
      d.prevRotation = d.rotation;
    }

    for (const b of this.state.blockers) {
      b.prevX = b.x;
      b.prevY = b.y;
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
    this._updateBeams(dt);
    this._updatePulses(dt);
    this._updateShake(dt);

    if (this.state.invulnTimer > 0) {
      this.state.invulnTimer = Math.max(0, this.state.invulnTimer - dt);
    }
    if (this.state.damageFlashTimer > 0) {
      this.state.damageFlashTimer = Math.max(0, this.state.damageFlashTimer - dt);
    }

    if (this.state.repulsorCooldown > 0) {
      this.state.repulsorCooldown = Math.max(0, this.state.repulsorCooldown - dt);
    }
    if (this.state.evadeCooldown > 0) {
      this.state.evadeCooldown = Math.max(0, this.state.evadeCooldown - dt);
    }

    if (this.state.keyFeedbackTimer > 0) {
      this.state.keyFeedbackTimer = Math.max(0, this.state.keyFeedbackTimer - dt);
      if (this.state.keyFeedbackTimer === 0 && this.state.lastKeyStatus !== 'idle') {
        this.state.lastKeyStatus = 'idle';
        this._emitHud();
      }
    }

    if (!playing) {
      // Gently glide catcher back to center on non-playing screens.
      const center = WORLD.width / 2;
      const diff = center - this.state.player.x;
      this.state.player.vx = diff * 2.5;
      this.state.player.x += this.state.player.vx * dt;
      return;
    }

    if (this.state.timeRemaining !== null) {
      const prevCeil = Math.ceil(this.state.timeRemaining);
      this.state.timeRemaining = Math.max(0, this.state.timeRemaining - dt);
      const nextCeil = Math.ceil(this.state.timeRemaining);
      if (nextCeil < prevCeil && nextCeil > 0 && nextCeil <= 10) {
        this.audio.playTimerWarn?.(nextCeil <= 3);
      }
      if (this.state.timeRemaining === 0) {
        this.state.failureReason = 'Time Expired';
        this._spawnPopup(this.state.player.x, this.state.player.y - 38, 'TIME EXPIRED', '#fb7185');
        this._emitHud(true);
        this._fsm.transition(GameState.LOSE);
        return;
      }
    }

    this._updateTimers(dt);
    this._updatePlayer(dt);
    this._updateBlockers(dt);
    this._updateSpawner(dt);
    this._updateValuables(dt);
    if (!isPlayingState(this.state.phase)) return;
    this._updateDebris(dt);
    if (!isPlayingState(this.state.phase)) return;
    this._syncActiveTarget();
    this._emitHud();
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

  /** @private — patrol blockers deterministically inside patrolBounds */
  _updateBlockers(dt) {
    for (const b of this.state.blockers) {
      b.x += b.dir * b.speed * dt;
      if (b.x <= b.patrolBounds.minX) {
        b.x = b.patrolBounds.minX;
        b.dir = 1;
      } else if (b.x >= b.patrolBounds.maxX) {
        b.x = b.patrolBounds.maxX;
        b.dir = -1;
      }
    }
  }

  /** @private */
  _updateSpawner(dt) {
    this.spawnTimer -= dt;
    if (this.spawnTimer > 0) return;

    const cfg = this.state.levelConfig;
    this.spawnTimer += cfg.spawnInterval * (0.85 + Math.random() * 0.3);

    let kind = pickSpawnKind(cfg);
    const upperDebris = this.state.debris.filter((d) => d.y < 240);
    if (
      kind === 'hazard' &&
      ((Number.isFinite(cfg.maxActiveDebris) && this.state.debris.length >= cfg.maxActiveDebris) ||
        upperDebris.length >= 2)
    ) {
      kind = 'star';
    }

    const speed =
      cfg.fallSpeedMin +
      Math.random() * (cfg.fallSpeedMax - cfg.fallSpeedMin) +
      (kind === 'comet' ? 35 : 0);

    const radius = kind === 'hazard' ? 17 : kind === 'comet' ? 13 : 14;
    const margin = radius + 56;
    const minSpacing = cfg.minSpacing ?? 72;

    // Pick a spawn X with generous horizontal spacing from upper-screen objects.
    let x = margin + Math.random() * Math.max(10, WORLD.width - margin * 2);
    const upperObjects = [...this.state.valuables, ...this.state.debris].filter((o) => o.y < 220);
    for (let attempt = 0; attempt < 6; attempt++) {
      const candidate = margin + Math.random() * Math.max(10, WORLD.width - margin * 2);
      const tooClose = upperObjects.some((o) => Math.abs(o.x - candidate) < minSpacing);
      if (!tooClose) {
        x = candidate;
        break;
      }
    }

    if (kind === 'hazard') {
      const id = `DEB-${String(this._nextDebrisSeq++).padStart(2, '0')}`;
      this.state.debris.push(
        createDebris({
          id,
          x,
          y: -radius * 2,
          vx: this.state.level === 1 ? 0 : (Math.random() - 0.5) * 48,
          vy: speed,
          radius,
          rotation: Math.random() * Math.PI * 2,
          spin: (Math.random() - 0.5) * (this.state.level === 1 ? 1.2 : 2.4),
        }),
      );
      return;
    }

    const meta = pickValuableMetadata(kind, this.state.level);
    const seq = String(this._nextValuableSeq++).padStart(2, '0');
    const id = `${kind === 'comet' ? 'CMT' : 'STR'}-${seq}`;
    const ttl = Math.max(3.5, Math.min(10, (WORLD.height + 80) / speed + 1.2));

    this.state.valuables.push(
      createValuableObject({
        id,
        kind,
        label: meta.label,
        promptText: meta.promptText,
        value: kind === 'comet' ? 25 : 10,
        speed,
        ttl,
        maxTtl: ttl,
        x,
        y: -radius * 2,
        vx: 0,
        vy: speed,
        radius,
        rotation: Math.random() * Math.PI * 2,
        spin: (Math.random() - 0.5) * 1.4,
      }),
    );
  }

  /** @private */
  _updateValuables(dt) {
    const p = this.state.player;
    const remaining = [];

    for (const item of this.state.valuables) {
      item.x += item.vx * dt;
      item.y += item.vy * dt;
      item.rotation += item.spin * dt;
      item.ttl -= dt;

      if (item.ttl <= 0) {
        if (p.activeTargetID === item.id) {
          p.activeTargetID = null;
          this._resetTypingState();
        }
        this._applyMissedValuablePenalty(item, 'EXPIRED');
        if (!isPlayingState(this.state.phase)) return;
        continue;
      }

      // Sub-stepped circle-vs-AABB collision against moving blockers (prevents tunneling).
      for (const blocker of this.state.blockers) {
        if (sweptCircleVsAABB(item, blocker)) {
          this._spawnBurst(item.x, item.y, '#f59e0b', 4);
        }
      }

      // Swept circle-vs-circle catch check against Catcher craft.
      if (
        sweptCircleVsCircle(
          item.prevX,
          item.prevY,
          item.x,
          item.y,
          item.radius,
          p.prevX,
          p.prevY,
          p.x,
          p.y,
          p.radius,
        )
      ) {
        if (p.activeTargetID === item.id) {
          p.activeTargetID = null;
          this._resetTypingState();
        }
        this._handleValuableCatch(item);
        if (!isPlayingState(this.state.phase)) return;
        continue;
      }

      if (item.y - item.radius > WORLD.height + 16) {
        if (p.activeTargetID === item.id) {
          p.activeTargetID = null;
          this._resetTypingState();
        }
        this._applyMissedValuablePenalty(item, 'LOST');
        if (!isPlayingState(this.state.phase)) return;
        continue;
      }

      remaining.push(item);
    }

    this.state.valuables = remaining;
  }

  /** @private */
  _updateDebris(dt) {
    const p = this.state.player;
    const remaining = [];

    for (const deb of this.state.debris) {
      deb.x += deb.vx * dt;
      deb.y += deb.vy * dt;
      deb.rotation += deb.spin * dt;

      if (deb.deflectedTimer > 0) {
        deb.deflectedTimer = Math.max(0, deb.deflectedTimer - dt);
        if (deb.deflectedTimer === 0) deb.deflected = false;
      }

      // Gently restore downward pull on repulsed debris that stays in bounds.
      if (deb.vy < 120) {
        deb.vy += 260 * dt;
      }

      // Gentle horizontal deflection off orbital frame walls.
      const minX = deb.radius + 24;
      const maxX = WORLD.width - deb.radius - 24;
      if (deb.x < minX) {
        deb.x = minX;
        deb.vx = Math.abs(deb.vx);
      } else if (deb.x > maxX) {
        deb.x = maxX;
        deb.vx = -Math.abs(deb.vx);
      }

      // Remove deflected debris launched clear out the top of the sector.
      if (deb.deflected && deb.y + deb.radius < -120 && deb.vy < 0) {
        continue;
      }

      // Sub-stepped circle-vs-AABB collision against moving blockers (prevents tunneling).
      for (const blocker of this.state.blockers) {
        if (sweptCircleVsAABB(deb, blocker)) {
          this._spawnBurst(deb.x, deb.y, '#f59e0b', 4);
        }
      }

      // Swept circle-vs-circle collision against Catcher craft (respects i-frames).
      if (
        deb.deflectedTimer <= 0 &&
        this.state.invulnTimer <= 0 &&
        sweptCircleVsCircle(
          deb.prevX,
          deb.prevY,
          deb.x,
          deb.y,
          deb.radius,
          p.prevX,
          p.prevY,
          p.x,
          p.y,
          p.radius,
        )
      ) {
        this._handleDebrisHit(deb);
        if (!isPlayingState(this.state.phase)) return;
        continue;
      }

      if (deb.y - deb.radius > WORLD.height + 16) {
        continue;
      }

      remaining.push(deb);
    }

    this.state.debris = remaining;
  }

  /** @private — keep catcher activeTargetID locked on the active or closest valuable */
  _syncActiveTarget() {
    const p = this.state.player;
    const current = p.activeTargetID
      ? this.state.valuables.find((v) => v.id === p.activeTargetID)
      : null;
    if (current) return;

    if (this.state.manualFocusID !== null || this.state.bufferLocked) {
      this._resetTypingState();
    }

    if (this.state.valuables.length === 0) {
      p.activeTargetID = null;
      return;
    }

    const next = this._findClosestMatchingValuable('');
    p.activeTargetID = next ? next.id : null;
  }

  /** @private */
  _getComboMultiplier() {
    return Math.min(
      PENALTY_CONFIG.MAX_MULTIPLIER,
      1 + Math.floor(this.state.combo / PENALTY_CONFIG.COMBO_STEP),
    );
  }

  /** @private */
  _handleValuableCatch(item) {
    this.state.objectsCaught += 1;
    this.state.combo += 1;
    if (this.state.combo > this.state.bestCombo) {
      this.state.bestCombo = this.state.combo;
    }
    const mult = this._getComboMultiplier();
    const earned = item.value * mult;
    this.state.score += earned;
    const tag = mult > 1 ? `+${earned} ${mult}x` : `+${earned}`;

    if (item.kind === 'comet') {
      this.audio.playBonus();
      this._spawnBurst(item.x, item.y, '#22d3ee', 10);
      this._spawnBurst(item.x, item.y, '#a5f3fc', 5);
      this._spawnPopup(item.x, item.y - 10, tag, '#a5f3fc');
    } else {
      this.audio.playCatch();
      this._spawnBurst(item.x, item.y, '#fbbf24', 8);
      this._spawnBurst(item.x, item.y, '#fde68a', 4);
      this._spawnPopup(item.x, item.y - 10, tag, '#fde68a');
    }

    this._emitHud(true);

    if (this.state.score >= this.state.levelConfig.targetScore) {
      if (this.state.phase === GameState.PLAYING_L1) {
        this._fsm.transition(GameState.L2_INTRO);
      } else if (this.state.phase === GameState.PLAYING_L2) {
        this._fsm.transition(GameState.WIN);
      }
    }
  }

  /** @private — fair Medium penalty for wrong keystrokes (deduct combo + flash + micro shake) */
  _applyWrongKeyPenalty() {
    const prevCombo = this.state.combo;
    if (prevCombo > 0) {
      this.state.combo = Math.max(0, prevCombo - PENALTY_CONFIG.TYPO_COMBO_LOSS);
      this._spawnPopup(
        this.state.player.x,
        this.state.player.y - 34,
        `MISS -${prevCombo - this.state.combo} CMB`,
        '#f59e0b',
      );
    }
    this.state.lastKeyStatus = 'miss';
    this.state.keyFeedbackTimer = 0.28;
    const dirX = this.state.player.vx >= 0 ? 1 : -1;
    this._triggerShake(dirX, 0.2, PENALTY_CONFIG.SHAKE_TYPO, 0.13);
    this.audio.playTypeError();
    this._emitHud(true);
  }

  /** @private — penalty when a valuable object expires or drifts out of bounds */
  _applyMissedValuablePenalty(item, reason) {
    const hullLoss =
      item.kind === 'comet' ? PENALTY_CONFIG.MISS_COMET_HULL : PENALTY_CONFIG.MISS_STAR_HULL;
    this.state.combo = 0;
    this._damageHull(hullLoss);
    this.state.lastKeyStatus = 'penalty';
    this.state.keyFeedbackTimer = 0.34;
    this._triggerDamageFlash('#f59e0b', 0.28);
    this._triggerShake(0, 1, PENALTY_CONFIG.SHAKE_MISS, 0.19);
    const py = Math.min(WORLD.height - 28, Math.max(30, item.y));
    this._spawnPopup(item.x, py, `${reason} -${hullLoss}%`, '#f59e0b');
    this.audio.playMiss();
    this._emitHud(true);

    if (this.state.hull <= 0) {
      this.state.failureReason = 'Hull Depleted';
      this._fsm.transition(GameState.LOSE);
    }
  }

  /** @private — heavy penalty for colliding with debris */
  _handleDebrisHit(deb) {
    const p = this.state.player;
    const hadCombo = this.state.combo;
    this.state.combo = 0;
    this.state.invulnTimer = PENALTY_CONFIG.DEBRIS_INVULN_SEC;
    this._damageHull(PENALTY_CONFIG.DEBRIS_HULL);
    this.state.lastKeyStatus = 'penalty';
    this.state.keyFeedbackTimer = 0.42;

    const dirX = p.x >= deb.x ? 1 : -1;
    this._triggerDamageFlash('#ef4444', 0.36);
    this._triggerShake(dirX, 0.65, PENALTY_CONFIG.SHAKE_DEBRIS, 0.28);

    this.audio.playHazard();
    this._spawnBurst(deb.x, deb.y, '#ef4444', 12);
    this._spawnBurst(deb.x, deb.y, '#f59e0b', 7);
    const msg = hadCombo >= 2
      ? `BREACH -${PENALTY_CONFIG.DEBRIS_HULL}%`
      : `BREACH -${PENALTY_CONFIG.DEBRIS_HULL}%`;
    this._spawnPopup(deb.x, deb.y - 12, msg, '#fb7185');
    if (hadCombo >= 2) {
      this._spawnPopup(p.x, p.y - 42, 'STREAK BROKEN', '#f59e0b');
    }
    this._emitHud(true);

    if (this.state.hull <= 0) {
      this.state.failureReason = 'Hull Depleted';
      this._fsm.transition(GameState.LOSE);
    }
  }

  /** @private */
  _damageHull(amount) {
    this.state.hull = Math.max(0, Math.round(this.state.hull - amount));
    this.state.lives = this.state.hull <= 0 ? 0 : Math.ceil((this.state.hull / PENALTY_CONFIG.MAX_HULL) * 3);
  }

  /** @private */
  _triggerDamageFlash(color, duration) {
    this.state.damageFlashColor = color;
    this.state.damageFlashDuration = duration;
    this.state.damageFlashTimer = duration;
  }

  /** @private — directional damped screen shake */
  _triggerShake(dirX, dirY, intensity, duration) {
    const s = this.state.shake;
    if (s.timer > 0 && intensity < s.intensity * 0.6) return;
    const mag = Math.hypot(dirX, dirY) || 1;
    s.dirX = dirX / mag;
    s.dirY = dirY / mag;
    s.intensity = intensity;
    s.duration = duration;
    s.timer = duration;
  }

  /** @private */
  _updateShake(dt) {
    const s = this.state.shake;
    if (s.timer <= 0) {
      s.x = 0;
      s.y = 0;
      return;
    }
    s.timer = Math.max(0, s.timer - dt);
    if (s.timer === 0) {
      s.x = 0;
      s.y = 0;
      s.intensity = 0;
      return;
    }
    const progress = 1 - s.timer / s.duration;
    const decay = 1 - progress;
    const wave = Math.sin(progress * Math.PI * 6);
    const amp = s.intensity * decay * wave;
    // Primary recoil along impact direction + subtle perpendicular jitter.
    const jitter = Math.sin(progress * Math.PI * 11) * s.intensity * 0.18 * decay;
    s.x = s.dirX * amp - s.dirY * jitter;
    s.y = s.dirY * amp + s.dirX * jitter;
  }

  /** @private */
  _spawnBurst(x, y, color, count) {
    const cap = FX_CAPS.PARTICLES;
    if (this.state.particles.length + count > cap) {
      const overflow = this.state.particles.length + count - cap;
      this.state.particles.splice(0, Math.min(overflow, this.state.particles.length));
    }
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
    if (this.state.popups.length >= FX_CAPS.POPUPS) {
      this.state.popups.shift();
    }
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
  _updateBeams(dt) {
    if (this.state.beams.length === 0) return;

    const p = this.state.player;
    const alive = [];
    for (const beam of this.state.beams) {
      beam.life -= dt;
      if (beam.life <= 0) continue;
      // Keep origin tethered to the moving Catcher craft during beam flash.
      beam.fromX = p.x;
      beam.fromY = p.y - p.height * 0.35;
      alive.push(beam);
    }
    this.state.beams = alive;
  }

  /** @private */
  _updatePulses(dt) {
    if (this.state.pulses.length === 0) return;

    const alive = [];
    for (const pulse of this.state.pulses) {
      pulse.life -= dt;
      if (pulse.life <= 0) continue;
      const progress = 1 - pulse.life / pulse.maxLife;
      const eased = 1 - Math.pow(1 - progress, 3);
      pulse.radius = 18 + (pulse.maxRadius - 18) * eased;
      alive.push(pulse);
    }
    this.state.pulses = alive;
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
    const accuracy =
      this.state.totalKeystrokes > 0
        ? Math.round((this.state.correctKeystrokes / this.state.totalKeystrokes) * 100)
        : 100;
    this.onStateChange(this.state.phase, {
      score: this.state.score,
      level: this.state.level,
      lives: this.state.lives,
      hull: this.state.hull,
      bestCombo: this.state.bestCombo,
      objectsCaught: this.state.objectsCaught,
      accuracy,
      failureReason: this.state.failureReason || 'Hull Depleted',
      levelConfig: this.state.levelConfig,
      pausedFrom: this._pausedFrom,
      locked: this.state.transitionLockRemaining > 0,
    });
  }

  /** @private — emit structured HUD state only when tracked fields change */
  _emitHud(force = false) {
    const active = this.state.player.activeTargetID
      ? this.state.valuables.find((v) => v.id === this.state.player.activeTargetID)
      : null;

    const hud = createHudState({
      score: this.state.score,
      goal: this.state.levelConfig.targetScore,
      level: this.state.level,
      lives: this.state.lives,
      hull: this.state.hull,
      maxHull: this.state.maxHull,
      combo: this.state.combo,
      bestCombo: this.state.bestCombo,
      comboMultiplier: this._getComboMultiplier(),
      timeRemaining: this.state.timeRemaining,
      phase: this.state.phase,
      activeTargetID: active ? active.id : null,
      activeTargetLabel: active ? active.label : '',
      activePrompt: active ? active.promptText : '',
      typingBuffer: this.state.typingBuffer,
      bufferLocked: this.state.bufferLocked,
      manualFocus: this.state.manualFocusID !== null,
      activeCommand: this.state.activeCommand,
      repulsorCooldown: this.state.repulsorCooldown,
      evadeCooldown: this.state.evadeCooldown,
      lastKeyStatus: this.state.lastKeyStatus,
      valuableCount: this.state.valuables.length,
      debrisCount: this.state.debris.length,
      blockerCount: this.state.blockers.length,
    });

    const sig = [
      hud.score,
      hud.goal,
      hud.level,
      hud.lives,
      hud.hull,
      hud.combo,
      hud.comboMultiplier,
      hud.timeRemaining === null ? '' : Math.ceil(hud.timeRemaining),
      hud.phase,
      hud.activeTargetID || '',
      hud.activePrompt,
      hud.typingBuffer,
      hud.bufferLocked ? 1 : 0,
      hud.manualFocus ? 1 : 0,
      hud.activeCommand || '',
      hud.repulsorCooldown.toFixed(1),
      hud.evadeCooldown.toFixed(1),
      hud.lastKeyStatus,
      hud.valuableCount,
      hud.debrisCount,
      hud.blockerCount,
    ].join('|');

    if (!force && sig === this._lastHudSignature) return;
    this._lastHudSignature = sig;
    this.state.hud = hud;
    this.onHudChange(hud);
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
