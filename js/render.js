/**
 * render.js
 * DPR-aware Canvas 2D renderer for Astro Catcher.
 * Strictly reads state snapshots — never mutates simulation state.
 */

const PALETTE = Object.freeze({
  bgTop: '#050814',
  bgBottom: '#0d1636',
  playerBody: '#e2e8f0',
  playerTrim: '#38bdf8',
  star: '#fde047',
  comet: '#67e8f9',
  hazard: '#fb7185',
});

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

    this.width = 0;
    this.height = 0;
    this.dpr = 1;

    /** @type {Array<{x: number, y: number, r: number, speed: number, alpha: number, phase: number}>} */
    this.stars = [];
    this.resize();
  }

  /**
   * Resize backing store to match CSS pixels * devicePixelRatio (capped at 2).
   * @returns {{ width: number, height: number, dpr: number }}
   */
  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width || window.innerWidth));
    const height = Math.max(1, Math.floor(rect.height || window.innerHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.width = width;
    this.height = height;
    this.dpr = dpr;

    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    this._seedStarfield();
    return { width, height, dpr };
  }

  /** Populate a parallax starfield proportional to viewport area. */
  _seedStarfield() {
    const count = Math.min(180, Math.max(60, Math.floor((this.width * this.height) / 9500)));
    this.stars = Array.from({ length: count }, (_, i) => {
      const layer = (i % 3) + 1;
      return {
        x: Math.random() * this.width,
        y: Math.random() * this.height,
        r: 0.7 + layer * 0.55,
        speed: 12 + layer * 18,
        alpha: 0.25 + layer * 0.22,
        phase: Math.random() * Math.PI * 2,
      };
    });
  }

  /**
   * Advance background star drift. Kept separate from physics so the menu stays alive.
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
   * @param {Object} state
   */
  render(state) {
    const { ctx, width, height } = this;
    const accent = state.levelConfig?.accentColor || PALETTE.playerTrim;

    this._drawBackground(ctx, width, height, accent, state.time);
    this._drawEntities(ctx, state.entities);
    this._drawPlayer(ctx, state.player, accent, state.time);
    this._drawParticles(ctx, state.particles);
  }

  /** @private */
  _drawBackground(ctx, width, height, accent, time) {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, PALETTE.bgTop);
    grad.addColorStop(1, PALETTE.bgBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    // Subtle cosmic nebula glow tuned to current level accent.
    const glow = ctx.createRadialGradient(
      width * 0.5,
      height * 0.35,
      10,
      width * 0.5,
      height * 0.35,
      Math.max(width, height) * 0.58,
    );
    glow.addColorStop(0, `${accent}1c`);
    glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);

    // Twinkling parallax stars.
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
  _drawEntities(ctx, entities) {
    if (!entities || entities.length === 0) return;

    for (const entity of entities) {
      ctx.save();
      ctx.translate(entity.x, entity.y);
      ctx.rotate(entity.rotation);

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
  _drawPlayer(ctx, player, accent, time) {
    const halfW = player.width / 2;
    const halfH = player.height / 2;
    const tilt = Math.max(-0.18, Math.min(0.18, player.vx * 0.0003));

    ctx.save();
    ctx.translate(player.x, player.y);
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

  /** @private — ready for Phase 2+ particle bursts */
  _drawParticles(ctx, particles) {
    if (!particles || particles.length === 0) return;

    for (const p of particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.maxLife);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}
