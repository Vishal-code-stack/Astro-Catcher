/**
 * levels.js
 * Data-driven level definitions and spawn-table helpers for Astro Catcher.
 * Zero dependencies — expand this file in later phases with waves, bosses,
 * power-up tables, and custom sector themes.
 */

/** @typedef {'star' | 'comet' | 'hazard'} EntityKind */

/**
 * @typedef {Object} BlockerSpec
 * @property {number} lane
 * @property {number} speed
 * @property {number} width
 * @property {number} height
 * @property {{ minX: number, maxX: number }} patrolBounds
 */

/**
 * @typedef {Object} LevelConfig
 * @property {number} level
 * @property {string} name
 * @property {number} targetScore
 * @property {number} startingLives
 * @property {number} spawnInterval   Seconds between spawns
 * @property {number} fallSpeedMin    Base minimum fall speed (px/s)
 * @property {number} fallSpeedMax    Base maximum fall speed (px/s)
 * @property {Record<EntityKind, number>} weights Relative spawn weights
 * @property {readonly BlockerSpec[]} blockers Patrol blocker definitions
 * @property {string} accentColor     Theme accent used by renderer
 */

/** Curated cosmic labels & short typing prompts for valuable space objects. */
export const VALUABLE_PROMPTS = Object.freeze({
  star: Object.freeze([
    { label: 'STAR-01', promptText: 'NOVA' },
    { label: 'STAR-02', promptText: 'SOL' },
    { label: 'STAR-03', promptText: 'VEGA' },
    { label: 'STAR-04', promptText: 'LYRA' },
    { label: 'STAR-05', promptText: 'IRIS' },
    { label: 'STAR-06', promptText: 'HALO' },
  ]),
  comet: Object.freeze([
    { label: 'COMET-A', promptText: 'ORION' },
    { label: 'COMET-B', promptText: 'PULSE' },
    { label: 'COMET-C', promptText: 'AETHER' },
    { label: 'COMET-D', promptText: 'ZENITH' },
    { label: 'COMET-E', promptText: 'DRIFT' },
  ]),
});

/** Escalated Level 2+ mixed cosmic & alphanumeric prompts (5-6 chars, crisp & readable). */
export const VALUABLE_PROMPTS_L2 = Object.freeze({
  star: Object.freeze([
    { label: 'STAR-X1', promptText: 'NEBULA' },
    { label: 'STAR-X2', promptText: 'PHOTON' },
    { label: 'STAR-X3', promptText: 'QUASAR' },
    { label: 'STAR-X4', promptText: 'VORTEX' },
    { label: 'STAR-X5', promptText: 'PULSAR' },
    { label: 'STAR-X6', promptText: 'SOLAR9' },
  ]),
  comet: Object.freeze([
    { label: 'COMET-X1', promptText: 'ZENITH' },
    { label: 'COMET-X2', promptText: 'AETHER' },
    { label: 'COMET-X3', promptText: 'ORION9' },
    { label: 'COMET-X4', promptText: 'COMET4' },
    { label: 'COMET-X5', promptText: 'DRIFT7' },
  ]),
});

/** @type {readonly LevelConfig[]} */
export const LEVELS = Object.freeze([
  {
    level: 1,
    name: 'Quiet Orbit (Training)',
    targetScore: 100,
    startingLives: 3,
    timeLimit: null,
    spawnInterval: 1.55,
    minSpacing: 145,
    maxActiveDebris: 2,
    fallSpeedMin: 78,
    fallSpeedMax: 105,
    weights: { star: 0.78, comet: 0.14, hazard: 0.08 },
    blockers: Object.freeze([]),
    accentColor: '#22d3ee',
  },
  {
    level: 2,
    name: 'Meteor Drift (Escalated)',
    targetScore: 250,
    startingLives: 3,
    timeLimit: 55,
    spawnInterval: 0.74,
    minSpacing: 104,
    maxActiveDebris: 4,
    fallSpeedMin: 165,
    fallSpeedMax: 245,
    weights: { star: 0.58, comet: 0.22, hazard: 0.2 },
    blockers: Object.freeze([
      {
        lane: 1,
        speed: 120,
        width: 116,
        height: 16,
        patrolBounds: { minX: 120, maxX: 600 },
      },
      {
        lane: 2,
        speed: 140,
        width: 108,
        height: 16,
        patrolBounds: { minX: 360, maxX: 840 },
      },
    ]),
    accentColor: '#38bdf8',
  },
  {
    level: 3,
    name: 'Solar Squall',
    targetScore: 450,
    startingLives: 3,
    spawnInterval: 0.72,
    fallSpeedMin: 210,
    fallSpeedMax: 320,
    weights: { star: 0.5, comet: 0.22, hazard: 0.28 },
    blockers: Object.freeze([
      {
        lane: 1,
        speed: 165,
        width: 124,
        height: 16,
        patrolBounds: { minX: 120, maxX: 840 },
      },
      {
        lane: 2,
        speed: 185,
        width: 116,
        height: 16,
        patrolBounds: { minX: 180, maxX: 780 },
      },
    ]),
    accentColor: '#fbbf24',
  },
]);

/**
 * Return the configuration for a given 1-based level number.
 * Levels beyond the authored table scale smoothly so endless play works cleanly.
 * @param {number} levelNumber
 * @returns {LevelConfig}
 */
export function getLevelConfig(levelNumber) {
  const safeLevel = Math.max(1, Math.floor(levelNumber));
  if (safeLevel <= LEVELS.length) {
    return LEVELS[safeLevel - 1];
  }

  const extra = safeLevel - LEVELS.length;
  const last = LEVELS[LEVELS.length - 1];

  return {
    level: safeLevel,
    name: `Deep Sector ${safeLevel}`,
    targetScore: last.targetScore + extra * 250,
    startingLives: last.startingLives,
    spawnInterval: Math.max(0.42, last.spawnInterval - extra * 0.05),
    fallSpeedMin: last.fallSpeedMin + extra * 22,
    fallSpeedMax: last.fallSpeedMax + extra * 28,
    weights: {
      star: Math.max(0.42, last.weights.star - extra * 0.02),
      comet: last.weights.comet,
      hazard: Math.min(0.4, last.weights.hazard + extra * 0.02),
    },
    blockers: last.blockers.map((b) => ({
      ...b,
      speed: b.speed + extra * 15,
      patrolBounds: { ...b.patrolBounds },
    })),
    accentColor: extra % 2 === 0 ? '#22d3ee' : '#fbbf24',
  };
}

/**
 * Choose an entity kind from a level's weighted spawn table.
 * @param {LevelConfig} levelConfig
 * @param {() => number} [rng=Math.random]
 * @returns {EntityKind}
 */
export function pickSpawnKind(levelConfig, rng = Math.random) {
  const entries = Object.entries(levelConfig.weights);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  if (total <= 0) return 'star';

  let roll = rng() * total;
  for (const [kind, weight] of entries) {
    roll -= weight;
    if (roll <= 0) {
      return /** @type {EntityKind} */ (kind);
    }
  }
  return 'star';
}

/**
 * Pick structured label & typing prompt text for a valuable space object.
 * Level 2+ uses slightly longer mixed cosmic/alphanumeric prompts.
 * @param {'star' | 'comet'} kind
 * @param {number} [level=1]
 * @param {() => number} [rng=Math.random]
 * @returns {{ label: string, promptText: string }}
 */
export function pickValuableMetadata(kind, level = 1, rng = Math.random) {
  const bank = level >= 2 ? VALUABLE_PROMPTS_L2 : VALUABLE_PROMPTS;
  const pool = kind === 'comet' ? bank.comet : bank.star;
  const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(rng() * pool.length)));
  return pool[idx];
}
