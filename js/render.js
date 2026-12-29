/**
 * render.js
 * Full-viewport, DPR-aware Canvas 2D renderer with centered orbital playfield
 * framing for Astro Catcher. Strictly reads state snapshots — never mutates
 * simulation state.
 */

/** Logical world dimensions shared by physics and renderer for display parity. */
export const WORLD = Object.freeze({
  width: 960,
  height: 640,
});

const PALETTE = Object.freeze({
  bgTop: '#040712',
  bgBottom: '#0a122e',
  playfieldTop: 'rgba(8, 15, 38, 0.72)',
  playfieldBottom: 'rgba(4, 9, 24, 0.84)',
  playerBody: '#e2e8f0',
  playerTrim: '#38bdf8',
  star: '#fde047',
  comet: '#67e8f9',
  hazard: '#fb7185',
});

/** @param {number} a @param {number} b @param {number} t */
function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Draw a rounded rectangle path compatible with older browsers.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} x
 * @param {number} y
 * @param {number} w
 * @param {number} h
 * @param {number} r
 */
function roundedRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export class Renderer {
  /**
   * @param {HTMLCanvasElement} canvas
   */
  constructor(canvas) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context.');
    }
    /** @type {CanvasRenderingContext2D} */
    this.ctx = ctx;

    // Logical world coordinate bounds used across simulation and rendering.
    this.worldWidth = WORLD.width;
    this.worldHeight = WORLD.height;

    // Full-viewport CSS metrics & backing-store DPR.
    this.width = 0;
    this.height = 0;
    this.dpr = 1;

    // Centered orbital playfield rect in viewport CSS pixels.
    this.playfield = {
      x: 0,
      y: 0,
      width: WORLD.width,
      height: WORLD.height,
      scale: 1,
      radius: 20,
    };

    /** @type {Array<{x: number, y: number, r: number, speed: number, alpha: number, phase: number}>} */
    this.stars = [];

    /** @type {MediaQueryList | null} */
    this._dprQuery = null;
    /** @type {(() => void) | null} */
    this._onDprChange = null;
    /** @type {(() => void) | null} */
    this._dprCallback = null;

    this.resize();
  }

  /**
   * Resize backing store to match full viewport * devicePixelRatio (capped at 2)
   * and recompute the centered orbital playfield frame.
   * @returns {{ width: number, height: number, dpr: number, playfield: typeof this.playfield }}
   */
  resize() {
    const parent = this.canvas.parentElement;
    const rect = (parent || this.canvas).getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width || window.innerWidth));
    const height = Math.max(1, Math.round(rect.height || window.innerHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.width = width;
    this.height = height;
    this.dpr = dpr;

    this.canvas.width = Math.max(1, Math.round(width * dpr));
    this.canvas.height = Math.max(1, Math.round(height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this._computePlayfieldLayout();
    this._seedStarfield();

    return {
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      playfield: { ...this.playfield },
    };
  }

  /**
   * Watch for live devicePixelRatio changes (e.g., moving window between displays
   * or changing browser zoom) and invoke callback after resizing.
   * @param {() => void} onChange
   */
  watchDpr(onChange) {
    this.unwatchDpr();
    if (typeof window.matchMedia !== 'function') return;

    this._dprCallback = onChange;
    const register = () => {
      const currentDpr = window.devicePixelRatio || 1;
      const query = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
      const listener = () => {
        if (this._dprCallback) this._dprCallback();
        this.unwatchDpr();
        this._dprCallback = onChange;
        register();
      };
      this._dprQuery = query;
      this._onDprChange = listener;
      if (typeof query.addEventListener === 'function') {
        query.addEventListener('change', listener, { once: true });
      } else if (typeof query.addListener === 'function') {
        query.addListener(listener);
      }
    };

    register();
  }

  /** Clean up DPR media-query listener. */
  unwatchDpr() {
    if (this._dprQuery && this._onDprChange) {
      if (typeof this._dprQuery.removeEventListener === 'function') {
        this._dprQuery.removeEventListener('change', this._onDprChange);
      } else if (typeof this._dprQuery.removeListener === 'function') {
        this._dprQuery.removeListener(this._onDprChange);
      }
    }
    this._dprQuery = null;
    this._onDprChange = null;
  }

  /**
   * Compute centered orbital playfield transform with safe margins for HUD/status bar.
   * Preserves exact logical aspect ratio so physics & typing timers match on every screen.
   * @private
   */
  _computePlayfieldLayout() {
    const isNarrow = this.width < 640;
    const sidePad = isNarrow ? 12 : 28;
    const topPad = isNarrow ? 64 : 74;
    const bottomPad = isNarrow ? 42 : 46;

    const availW = Math.max(120, this.width - sidePad * 2);
    const availH = Math.max(120, this.height - topPad - bottomPad);
    const scale = Math.min(availW / this.worldWidth, availH / this.worldHeight);

    const pfW = Math.round(this.worldWidth * scale);
    const pfH = Math.round(this.worldHeight * scale);
    const pfX = Math.round((this.width - pfW) / 2);
    const pfY = Math.round(topPad + (availH - pfH) / 2);

    this.playfield = {
      x: pfX,
      y: pfY,
      width: pfW,
      height: pfH,
      scale,
      radius: Math.max(12, Math.round(22 * Math.min(1.15, scale))),
    };
  }

  /**
   * Convert viewport client coordinates (mouse / touch) into logical world coordinates
   * inside the centered orbital playfield.
   * @param {number} clientX
   * @param {number} clientY
   * @returns {{ x: number, y: number, inside: boolean }}
   */
  viewportToWorld(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    const pf = this.playfield;
    const x = (vx - pf.x) / pf.scale;
    const y = (vy - pf.y) / pf.scale;
    const inside = x >= 0 && x <= this.worldWidth && y >= 0 && y <= this.worldHeight;
    return { x, y, inside };
  }

  /** Populate a full-viewport parallax starfield proportional to viewport area. */
  _seedStarfield() {
    const count = Math.min(220, Math.max(70, Math.floor((this.width * this.height) / 8500)));
    this.stars = Array.from({ length: count }, (_, i) => {
      const layer = (i % 3) + 1;
      return {
        x: Math.random() * this.width,
        y: Math.random() * this.height,
        r: 0.65 + layer * 0.5,
        speed: 10 + layer * 16,
        alpha: 0.22 + layer * 0.2,
        phase: Math.random() * Math.PI * 2,
      };
    });
  }

  /**
   * Advance ambient background star drift (runs on fixed timestep in engine).
   * @param {number} dt Seconds elapsed
   * @param {number} [speedMultiplier=1]
   */
  updateBackground(dt, speedMultiplier = 1) {
    for (const star of this.stars) {
      star.y += star.speed * speedMultiplier * dt;
      if (star.y - star.r > this.height) {
        star.y = -star.r;
        star.x = Math.random() * this.width;
      }
    }
  }

  /**
   * Draw one full frame from the current engine state snapshot.
   * Uses `alpha` in [0, 1) to interpolate positions smoothly between fixed ticks.
   * @param {Object} state
   * @param {number} [alpha=1]
   */
  render(state, alpha = 1) {
    const { ctx, width, height, playfield } = this;
    const accent = state.levelConfig?.accentColor || PALETTE.playerTrim;
    const t = Math.max(0, Math.min(1, alpha));

    // Re-assert DPR transform cleanly in case of external context mutations.
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Full-viewport deep-space backdrop and outer orbital rings.
    this._drawViewportBackdrop(ctx, width, height, accent, state.time);

    // 2. Outer plate / glass backdrop for centered orbital playfield.
    this._drawPlayfieldBackdrop(ctx, playfield, accent, state.time);

    // 3. World-space gameplay clipped cleanly inside the orbital playfield frame.
    ctx.save();
    roundedRectPath(ctx, playfield.x, playfield.y, playfield.width, playfield.height, playfield.radius);
    ctx.clip();
    ctx.translate(playfield.x, playfield.y);
    ctx.scale(playfield.scale, playfield.scale);

    this._drawPlayfieldGrid(ctx, accent, state.time);
    this._drawOrbitalTrack(ctx, state.player.y, accent);
    this._drawEntities(ctx, state.entities, t);
    this._drawPlayer(ctx, state.player, accent, state.time, t);
    this._drawParticles(ctx, state.particles, t);

    ctx.restore();

    // 4. Crisp outer frame stroke & orbital corner reticles drawn on top in CSS pixels.
    this._drawPlayfieldFrame(ctx, playfield, accent);
  }

  /** @private */
  _drawViewportBackdrop(ctx, width, height, accent, time) {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, PALETTE.bgTop);
    grad.addColorStop(1, PALETTE.bgBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    const cx = width * 0.5;
    const cy = height * 0.5;
    const outerR = Math.max(width, height) * 0.6;

    // Subtle cosmic nebula glow tuned to the current level accent.
    const glow = ctx.createRadialGradient(cx, cy * 0.85, 16, cx, cy * 0.85, outerR);
    glow.addColorStop(0, `${accent}18`);
    glow.addColorStop(0.5, `${accent}07`);
    glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);

    // Faint ambient orbital rings spanning the outer viewport.
    ctx.save();
    ctx.strokeStyle = `${accent}14`;
    ctx.lineWidth = 1;
    const ringBase = Math.min(this.playfield.width, this.playfield.height) * 0.62;
    for (let i = 0; i < 3; i++) {
      const r = ringBase + i * 85;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();

    // Twinkling full-viewport parallax stars.
    for (const star of this.stars) {
      const twinkle = 0.72 + 0.28 * Math.sin(time * 2.2 + star.phase);
      ctx.globalAlpha = star.alpha * twinkle;
      ctx.fillStyle = '#f8fafc';
      ctx.beginPath();
      ctx.arc(star.x, star.y, star.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  /** @private */
  _drawPlayfieldBackdrop(ctx, pf, accent, time) {
    ctx.save();
    // Soft outer halo shadow around the centered playfield.
    ctx.shadowColor = `${accent}26`;
    ctx.shadowBlur = 36;
    roundedRectPath(ctx, pf.x, pf.y, pf.width, pf.height, pf.radius);
    const fill = ctx.createLinearGradient(pf.x, pf.y, pf.x, pf.y + pf.height);
    fill.addColorStop(0, PALETTE.playfieldTop);
    fill.addColorStop(1, PALETTE.playfieldBottom);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.restore();

    // Subtle pulsing horizon glow inside bottom edge.
    const pulse = 0.85 + 0.15 * Math.sin(time * 1.6);
    const horizon = ctx.createRadialGradient(
      pf.x + pf.width * 0.5,
      pf.y + pf.height * 0.96,
      8,
      pf.x + pf.width * 0.5,
      pf.y + pf.height * 0.96,
      pf.width * 0.55 * pulse,
    );
    horizon.addColorStop(0, `${accent}1e`);
    horizon.addColorStop(1, 'transparent');
    ctx.save();
    roundedRectPath(ctx, pf.x, pf.y, pf.width, pf.height, pf.radius);
    ctx.clip();
    ctx.fillStyle = horizon;
    ctx.fillRect(pf.x, pf.y, pf.width, pf.height);
    ctx.restore();
  }

  /** @private — subtle coordinate arcs & latitude lines inside world space */
  _drawPlayfieldGrid(ctx, accent, time) {
    const w = this.worldWidth;
    const h = this.worldHeight;

    ctx.save();
    ctx.strokeStyle = `${accent}12`;
    ctx.lineWidth = 1;

    // Subtle concentric orbital arcs centered below the horizon.
    const arcCenterY = h * 1.65;
    for (let i = 1; i <= 4; i++) {
      ctx.beginPath();
      ctx.arc(w / 2, arcCenterY, h * 0.72 + i * 115, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
    }

    // Light vertical meridian guides.
    ctx.strokeStyle = `${accent}0a`;
    for (let x = 160; x < w; x += 160) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Subtle drifting scanline accent at very low opacity.
    const scanY = ((time * 28) % (h + 80)) - 40;
    const scanGrad = ctx.createLinearGradient(0, scanY - 24, 0, scanY + 24);
    scanGrad.addColorStop(0, 'transparent');
    scanGrad.addColorStop(0.5, `${accent}0d`);
    scanGrad.addColorStop(1, 'transparent');
    ctx.fillStyle = scanGrad;
    ctx.fillRect(0, scanY - 24, w, 48);

    ctx.restore();
  }

  /** @private — visual orbital rail under the catcher craft */
  _drawOrbitalTrack(ctx, playerY, accent) {
    const margin = 48;
    ctx.save();
    ctx.strokeStyle = `${accent}33`;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 8]);
    ctx.beginPath();
    ctx.moveTo(margin, playerY + 12);
    ctx.lineTo(this.worldWidth - margin, playerY + 12);
    ctx.stroke();
    ctx.setLineDash([]);

    // Endcap ticks
    ctx.strokeStyle = `${accent}66`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(margin, playerY + 6);
    ctx.lineTo(margin, playerY + 18);
    ctx.moveTo(this.worldWidth - margin, playerY + 6);
    ctx.lineTo(this.worldWidth - margin, playerY + 18);
    ctx.stroke();
    ctx.restore();
  }

  /** @private */
  _drawPlayfieldFrame(ctx, pf, accent) {
    // Crisp half-pixel aligned border for sharp lines at 1x and Retina DPR.
    const x = pf.x + 0.5;
    const y = pf.y + 0.5;
    const w = pf.width - 1;
    const h = pf.height - 1;

    ctx.save();
    roundedRectPath(ctx, x, y, w, h, pf.radius);
    ctx.strokeStyle = `${accent}52`;
    ctx.lineWidth = 1.25;
    ctx.stroke();

    // Corner reticle brackets framing the orbital sector.
    const tick = Math.min(20, Math.round(pf.radius * 0.95));
    const inset = 6;
    ctx.strokeStyle = `${accent}bb`;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';

    const corners = [
      [pf.x - inset, pf.y - inset, 1, 1],
      [pf.x + pf.width + inset, pf.y - inset, -1, 1],
      [pf.x - inset, pf.y + pf.height + inset, 1, -1],
      [pf.x + pf.width + inset, pf.y + pf.height + inset, -1, -1],
    ];

    for (const [cx, cy, dx, dy] of corners) {
      ctx.beginPath();
      ctx.moveTo(cx + dx * tick, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + dy * tick);
      ctx.stroke();
    }

    ctx.restore();
  }

  /** @private */
  _drawEntities(ctx, entities, alpha) {
    if (!entities || entities.length === 0) return;

    for (const entity of entities) {
      const ex = lerp(entity.prevX ?? entity.x, entity.x, alpha);
      const ey = lerp(entity.prevY ?? entity.y, entity.y, alpha);
      const erot = lerp(entity.prevRotation ?? entity.rotation, entity.rotation, alpha);

      ctx.save();
      ctx.translate(ex, ey);
      ctx.rotate(erot);

      if (entity.kind === 'star') {
        this._drawStarShape(ctx, entity.radius, PALETTE.star);
      } else if (entity.kind === 'comet') {
        this._drawComet(ctx, entity.radius, PALETTE.comet);
      } else {
        this._drawHazard(ctx, entity.radius, PALETTE.hazard);
      }

      ctx.restore();
    }
  }

  /** @private */
  _drawStarShape(ctx, r, color) {
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    const spikes = 5;
    for (let i = 0; i < spikes * 2; i++) {
      const rad = i % 2 === 0 ? r : r * 0.45;
      const angle = (i * Math.PI) / spikes - Math.PI / 2;
      const x = Math.cos(angle) * rad;
      const y = Math.sin(angle) * rad;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
  }

  /** @private */
  _drawComet(ctx, r, color) {
    const tail = ctx.createLinearGradient(0, -r * 2.6, 0, 0);
    tail.addColorStop(0, 'transparent');
    tail.addColorStop(1, `${color}99`);
    ctx.fillStyle = tail;
    ctx.beginPath();
    ctx.moveTo(-r * 0.65, 0);
    ctx.lineTo(0, -r * 2.6);
    ctx.lineTo(r * 0.65, 0);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.85, 0, Math.PI * 2);
    ctx.fill();
  }

  /** @private */
  _drawHazard(ctx, r, color) {
    ctx.fillStyle = '#3b1523';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.shadowColor = color;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    const sides = 7;
    for (let i = 0; i < sides; i++) {
      const angle = (i / sides) * Math.PI * 2;
      const wobble = i % 2 === 0 ? 1 : 0.78;
      const x = Math.cos(angle) * r * wobble;
      const y = Math.sin(angle) * r * wobble;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  /** @private */
  _drawPlayer(ctx, player, accent, time, alpha) {
    const halfW = player.width / 2;
    const halfH = player.height / 2;
    const px = lerp(player.prevX ?? player.x, player.x, alpha);
    const py = lerp(player.prevY ?? player.y, player.y, alpha);
    const tilt = Math.max(-0.18, Math.min(0.18, player.vx * 0.0003));

    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(tilt);

    // Thruster glow
    const pulse = 0.8 + 0.2 * Math.sin(time * 24);
    const thrust = ctx.createRadialGradient(0, halfH + 4, 2, 0, halfH + 8, halfW * 0.65 * pulse);
    thrust.addColorStop(0, `${accent}cc`);
    thrust.addColorStop(1, 'transparent');
    ctx.fillStyle = thrust;
    ctx.beginPath();
    ctx.arc(0, halfH + 8, halfW * 0.65 * pulse, 0, Math.PI * 2);
    ctx.fill();

    // Catcher cradle / hull
    ctx.fillStyle = PALETTE.playerBody;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(-halfW, -halfH * 0.6);
    ctx.quadraticCurveTo(0, halfH * 0.4, halfW, -halfH * 0.6);
    ctx.lineTo(halfW * 0.72, halfH);
    ctx.lineTo(-halfW * 0.72, halfH);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Glowing catcher rim
    ctx.strokeStyle = accent;
    ctx.lineWidth = 3;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.moveTo(-halfW * 0.92, -halfH * 0.52);
    ctx.quadraticCurveTo(0, halfH * 0.25, halfW * 0.92, -halfH * 0.52);
    ctx.stroke();

    ctx.restore();
  }

  /** @private */
  _drawParticles(ctx, particles, alpha) {
    if (!particles || particles.length === 0) return;

    for (const p of particles) {
      const px = lerp(p.prevX ?? p.x, p.x, alpha);
      const py = lerp(p.prevY ?? p.y, p.y, alpha);
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(px, py, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}
