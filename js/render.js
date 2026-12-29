/**
 * render.js
 * Deep Space Arcade Canvas 2D renderer (Phase 3).
 * Full-viewport, DPR-aware, centered orbital playfield with subtle parallax
 * starfield, thin orbital grid lines, glowing cyan/gold collectibles, warning
 * amber/red debris tokens, and crisp monospace telemetry typography.
 *
 * Strictly reads state snapshots — never mutates simulation state.
 */

/** Logical world dimensions shared by physics and renderer for display parity. */
export const WORLD = Object.freeze({
  width: 960,
  height: 640,
});

const MONO_FONT =
  'ui-monospace, "SF Mono", "Cascadia Mono", "Segoe UI Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace';

const PALETTE = Object.freeze({
  bgTop: '#02040a',
  bgMid: '#060c1f',
  bgBottom: '#0a142d',
  playfieldTop: 'rgba(5, 11, 26, 0.78)',
  playfieldBottom: 'rgba(2, 6, 16, 0.90)',

  cyan: '#22d3ee',
  cyanBright: '#a5f3fc',
  gold: '#fbbf24',
  goldBright: '#fde68a',

  amber: '#f59e0b',
  danger: '#ef4444',
  dangerBright: '#fb7185',
  debrisCore: '#200a10',

  playerHull: '#dbeafe',
  playerPlate: '#0f172a',
});

const STAR_TINTS = Object.freeze(['#f8fafc', '#e2e8f0', '#cffafe', '#fef3c7']);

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

    this.worldWidth = WORLD.width;
    this.worldHeight = WORLD.height;

    this.width = 0;
    this.height = 0;
    this.dpr = 1;

    this.playfield = {
      x: 0,
      y: 0,
      width: WORLD.width,
      height: WORLD.height,
      scale: 1,
      radius: 14,
    };

    /** @type {Array<{x: number, y: number, r: number, speed: number, alpha: number, phase: number, layer: number, color: string}>} */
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
   */
  resize() {
    const parent = this.canvas.parentElement;
    const rect = (parent || this.canvas).getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width || window.innerWidth));
    const height = Math.max(1, Math.round(rect.height || window.innerHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const dimsChanged =
      width !== this.width || height !== this.height || dpr !== this.dpr;
    if (!dimsChanged && this.stars.length > 0) {
      return {
        width: this.width,
        height: this.height,
        dpr: this.dpr,
        playfield: { ...this.playfield },
      };
    }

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
   * Watch for live devicePixelRatio changes (monitor switch or zoom).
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

  /** @private */
  _computePlayfieldLayout() {
    const isNarrow = this.width < 640;
    const sidePad = isNarrow ? 12 : 28;
    const topPad = isNarrow ? 80 : 88;
    const bottomPad = isNarrow ? 72 : 78;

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
      radius: Math.max(10, Math.round(14 * Math.min(1.15, scale))),
    };
  }

  /**
   * Convert viewport client coordinates (mouse / touch) into logical world coordinates.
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

  /** Populate a 3-layer parallax starfield with subtle cool/warm star tints. */
  _seedStarfield() {
    const count = Math.min(240, Math.max(84, Math.floor((this.width * this.height) / 7600)));
    this.stars = Array.from({ length: count }, (_, i) => {
      const layer = (i % 3) + 1; // 1 = far dust, 2 = mid, 3 = near bright glint
      const tintRoll = Math.random();
      const color =
        tintRoll < 0.62
          ? STAR_TINTS[0]
          : tintRoll < 0.78
            ? STAR_TINTS[1]
            : tintRoll < 0.9
              ? STAR_TINTS[2]
              : STAR_TINTS[3];
      return {
        x: Math.random() * this.width,
        y: Math.random() * this.height,
        r: layer === 1 ? 0.65 : layer === 2 ? 1.05 : 1.55,
        speed: layer === 1 ? 8 : layer === 2 ? 20 : 38,
        alpha: layer === 1 ? 0.3 : layer === 2 ? 0.52 : 0.78,
        phase: Math.random() * Math.PI * 2,
        layer,
        color,
      };
    });
  }

  /**
   * Advance vertical parallax star drift (called on fixed timestep).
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
   * @param {number} [alpha=1]
   */
  render(state, alpha = 1) {
    const { ctx, width, height, playfield } = this;
    const accent = state.levelConfig?.accentColor || PALETTE.cyan;
    const t = Math.max(0, Math.min(1, alpha));
    const px = lerp(state.player.prevX ?? state.player.x, state.player.x, t);
    const parallaxX = (px / this.worldWidth - 0.5) * -1; // Subtle opposing star shift.
    const shakeX = state.shake?.x || 0;
    const shakeY = state.shake?.y || 0;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Deep space backdrop + 3-layer parallax starfield + outer orbital rings.
    this._drawViewportBackdrop(ctx, width, height, accent, state.time, parallaxX);

    // Apply directional screen shake to the orbital playfield & frame.
    ctx.save();
    if (shakeX !== 0 || shakeY !== 0) {
      ctx.translate(shakeX, shakeY);
    }

    // 2. Centered orbital playfield glass plate.
    this._drawPlayfieldBackdrop(ctx, playfield, accent, state.time);

    // 3. Clipped world-space orbital grid & game entities.
    ctx.save();
    roundedRectPath(ctx, playfield.x, playfield.y, playfield.width, playfield.height, playfield.radius);
    ctx.clip();
    ctx.translate(playfield.x, playfield.y);
    ctx.scale(playfield.scale, playfield.scale);

    const valuables = state.valuables || [];
    const debris = state.debris || [];
    const blockers = state.blockers || [];
    const activeTargetID = state.player.activeTargetID || null;

    this._drawOrbitalGrid(ctx, accent, state.time, state.level, state.phase);
    this._drawOrbitalTrack(ctx, state.player.y, px, accent);
    this._drawBlockers(ctx, blockers, t);
    this._drawPulses(ctx, state.pulses);
    this._drawTargetLink(ctx, state.player, valuables, activeTargetID, t);
    this._drawBeams(ctx, state.beams);
    this._drawIncomingWarnings(ctx, debris, state.time);
    this._drawValuables(
      ctx,
      valuables,
      activeTargetID,
      state.typingBuffer || '',
      Boolean(state.bufferLocked),
      t,
      state.time,
    );
    this._drawDebris(ctx, debris, t, state.time);
    this._drawPlayer(ctx, state.player, accent, state.time, t, state.invulnTimer || 0);
    this._drawParticles(ctx, state.particles, t);
    this._drawPopups(ctx, state.popups, t);
    if (state.debugHitboxes) {
      this._drawDebugHitboxes(ctx, state, t);
    }

    ctx.restore();

    // 4. Razor-sharp orbital frame border, corner reticles, and damage flash.
    this._drawPlayfieldFrame(ctx, playfield, accent, state.levelConfig, state);

    ctx.restore();
  }

  /** @private */
  _drawViewportBackdrop(ctx, width, height, accent, time, parallaxX) {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, PALETTE.bgTop);
    grad.addColorStop(0.55, PALETTE.bgMid);
    grad.addColorStop(1, PALETTE.bgBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    const cx = width * 0.5;
    const cy = height * 0.5;

    // Restrained dual-tone deep-space nebula glow (cyan + faint gold).
    const cyanGlow = ctx.createRadialGradient(cx * 0.72, cy * 0.65, 16, cx * 0.72, cy * 0.65, Math.max(width, height) * 0.5);
    cyanGlow.addColorStop(0, 'rgba(34, 211, 238, 0.08)');
    cyanGlow.addColorStop(1, 'transparent');
    ctx.fillStyle = cyanGlow;
    ctx.fillRect(0, 0, width, height);

    const goldGlow = ctx.createRadialGradient(cx * 1.32, cy * 1.15, 12, cx * 1.32, cy * 1.15, Math.max(width, height) * 0.42);
    goldGlow.addColorStop(0, 'rgba(251, 191, 36, 0.045)');
    goldGlow.addColorStop(1, 'transparent');
    ctx.fillStyle = goldGlow;
    ctx.fillRect(0, 0, width, height);

    // Subtle outer orbital rings framing the sector in full-viewport space.
    ctx.save();
    ctx.lineWidth = 1;
    const ringBase = Math.min(this.playfield.width, this.playfield.height) * 0.66;
    for (let i = 0; i < 3; i++) {
      ctx.strokeStyle = i === 1 ? 'rgba(251, 191, 36, 0.055)' : `${accent}12`;
      ctx.setLineDash(i === 2 ? [4, 10] : []);
      ctx.beginPath();
      ctx.arc(cx, cy, ringBase + i * 92, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();

    // 3-layer parallax starfield with gentle horizontal response to player position.
    for (const star of this.stars) {
      const twinkle = 0.76 + 0.24 * Math.sin(time * (1.6 + star.layer * 0.6) + star.phase);
      const shift = parallaxX * star.layer * 14;
      let sx = (star.x + shift) % width;
      if (sx < 0) sx += width;

      ctx.globalAlpha = star.alpha * twinkle;
      ctx.fillStyle = star.color;
      ctx.beginPath();
      ctx.arc(sx, star.y, star.r, 0, Math.PI * 2);
      ctx.fill();

      // Tiny crisp cross glint on select foreground stars.
      if (star.layer === 3 && twinkle > 0.94) {
        const arm = star.r * 3.1;
        ctx.strokeStyle = star.color;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(sx - arm, star.y);
        ctx.lineTo(sx + arm, star.y);
        ctx.moveTo(sx, star.y - arm);
        ctx.lineTo(sx, star.y + arm);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  /** @private */
  _drawPlayfieldBackdrop(ctx, pf, accent, time) {
    ctx.save();
    ctx.shadowColor = `${accent}20`;
    ctx.shadowBlur = 34;
    roundedRectPath(ctx, pf.x, pf.y, pf.width, pf.height, pf.radius);
    const fill = ctx.createLinearGradient(pf.x, pf.y, pf.x, pf.y + pf.height);
    fill.addColorStop(0, PALETTE.playfieldTop);
    fill.addColorStop(1, PALETTE.playfieldBottom);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.restore();

    // Very subtle bottom orbital horizon sheen.
    const pulse = 0.88 + 0.12 * Math.sin(time * 1.4);
    const horizon = ctx.createRadialGradient(
      pf.x + pf.width * 0.5,
      pf.y + pf.height * 0.98,
      8,
      pf.x + pf.width * 0.5,
      pf.y + pf.height * 0.98,
      pf.width * 0.5 * pulse,
    );
    horizon.addColorStop(0, `${accent}18`);
    horizon.addColorStop(1, 'transparent');

    ctx.save();
    roundedRectPath(ctx, pf.x, pf.y, pf.width, pf.height, pf.radius);
    ctx.clip();
    ctx.fillStyle = horizon;
    ctx.fillRect(pf.x, pf.y, pf.width, pf.height);
    ctx.restore();
  }

  /** @private — crisp thin orbital grid lines & monospace sector ticks */
  _drawOrbitalGrid(ctx, accent, time, level, phase) {
    const w = this.worldWidth;
    const h = this.worldHeight;

    ctx.save();

    // Fine rectangular telemetry grid (very low alpha for crisp readability).
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.055)';
    ctx.lineWidth = 0.8;
    for (let x = 80; x < w; x += 80) {
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
      ctx.stroke();
    }
    for (let y = 80; y < h; y += 80) {
      ctx.beginPath();
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
      ctx.stroke();
    }

    // Stronger primary meridian crosshairs.
    ctx.strokeStyle = `${accent}14`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(w / 2 + 0.5, 0);
    ctx.lineTo(w / 2 + 0.5, h);
    ctx.moveTo(0, h / 2 + 0.5);
    ctx.lineTo(w, h / 2 + 0.5);
    ctx.stroke();

    // Thin concentric orbital arcs centered below the horizon.
    const arcCenterY = h * 1.62;
    for (let i = 1; i <= 5; i++) {
      ctx.strokeStyle = i === 3 ? 'rgba(251, 191, 36, 0.09)' : `${accent}16`;
      ctx.lineWidth = i === 3 ? 1 : 0.8;
      ctx.beginPath();
      ctx.arc(w / 2, arcCenterY, h * 0.66 + i * 104, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
    }

    // Subtle radar sweep band moving gently downward.
    const scanY = ((time * 24) % (h + 90)) - 45;
    const scanGrad = ctx.createLinearGradient(0, scanY - 26, 0, scanY + 26);
    scanGrad.addColorStop(0, 'transparent');
    scanGrad.addColorStop(0.5, `${accent}0a`);
    scanGrad.addColorStop(1, 'transparent');
    ctx.fillStyle = scanGrad;
    ctx.fillRect(0, scanY - 26, w, 52);

    // Subtle monospace coordinate ticks along left/top margins.
    ctx.fillStyle = 'rgba(124, 147, 173, 0.42)';
    ctx.font = `600 10px ${MONO_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let x = 160; x < w; x += 160) {
      ctx.fillText(String(x).padStart(3, '0'), x, 8);
    }

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let y = 160; y < h - 80; y += 160) {
      ctx.fillText(`Y${y}`, 10, y);
    }

    // Faint centered watermark tag inside deep background.
    ctx.fillStyle = 'rgba(34, 211, 238, 0.065)';
    ctx.font = `700 11px ${MONO_FONT}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(`SEC-0${level ?? 1} // ${phase || 'ORBITAL GRID'}`, w - 12, 8);

    ctx.restore();
  }

  /** @private — thin orbital rail under catcher with live X marker */
  _drawOrbitalTrack(ctx, playerY, playerX, accent) {
    const margin = 44;
    const railY = playerY + 14;

    ctx.save();
    ctx.strokeStyle = `${accent}36`;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 7]);
    ctx.beginPath();
    ctx.moveTo(margin, railY);
    ctx.lineTo(this.worldWidth - margin, railY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Active highlight segment under catcher.
    ctx.strokeStyle = `${accent}bb`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(Math.max(margin, playerX - 54), railY);
    ctx.lineTo(Math.min(this.worldWidth - margin, playerX + 54), railY);
    ctx.stroke();

    // Endcap brackets.
    ctx.strokeStyle = `${PALETTE.gold}77`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(margin, railY - 6);
    ctx.lineTo(margin, railY + 6);
    ctx.moveTo(this.worldWidth - margin, railY - 6);
    ctx.lineTo(this.worldWidth - margin, railY + 6);
    ctx.stroke();

    ctx.restore();
  }

  /** @private — warning amber/red chevrons at top edge for incoming debris */
  _drawIncomingWarnings(ctx, entities, time) {
    if (!entities || entities.length === 0) return;

    const pulse = 0.55 + 0.45 * Math.sin(time * 18);
    ctx.save();
    for (const entity of entities) {
      if (entity.kind !== 'hazard' || entity.y > 22) continue;

      ctx.globalAlpha = pulse;
      ctx.strokeStyle = PALETTE.amber;
      ctx.fillStyle = PALETTE.danger;
      ctx.lineWidth = 1.6;

      ctx.beginPath();
      ctx.moveTo(entity.x, 30);
      ctx.lineTo(entity.x - 9, 14);
      ctx.lineTo(entity.x + 9, 14);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#fff';
      ctx.font = `700 10px ${MONO_FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('!', entity.x, 20);
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  /** @private */
  _drawPlayfieldFrame(ctx, pf, accent, levelConfig, state) {
    const x = pf.x + 0.5;
    const y = pf.y + 0.5;
    const w = pf.width - 1;
    const h = pf.height - 1;

    const flashTimer = state?.damageFlashTimer || 0;
    const flashDur = state?.damageFlashDuration || 0;
    const flashRatio = flashDur > 0 && flashTimer > 0 ? Math.min(1, flashTimer / flashDur) : 0;
    const flashColor = state?.damageFlashColor || PALETTE.danger;

    ctx.save();
    roundedRectPath(ctx, x, y, w, h, pf.radius);
    ctx.strokeStyle = flashRatio > 0 ? flashColor : `${accent}4c`;
    ctx.lineWidth = flashRatio > 0 ? 1 + flashRatio * 2.5 : 1;
    if (flashRatio > 0) {
      ctx.shadowColor = flashColor;
      ctx.shadowBlur = 18 * flashRatio;
    }
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Corner reticle brackets (cyan + gold micro-accents).
    const tick = Math.min(22, Math.round(pf.radius * 1.4));
    const inset = 6;
    ctx.lineWidth = 2;
    ctx.lineCap = 'square';

    const corners = [
      [pf.x - inset, pf.y - inset, 1, 1, PALETTE.cyan],
      [pf.x + pf.width + inset, pf.y - inset, -1, 1, PALETTE.gold],
      [pf.x - inset, pf.y + pf.height + inset, 1, -1, PALETTE.gold],
      [pf.x + pf.width + inset, pf.y + pf.height + inset, -1, -1, PALETTE.cyan],
    ];

    for (const [cx, cy, dx, dy, color] of corners) {
      ctx.strokeStyle = color;
      ctx.shadowColor = color;
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.moveTo(cx + dx * tick, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + dy * tick);
      ctx.stroke();
    }

    // Crisp outer monospace tag above bottom-left corner if room allows.
    ctx.shadowBlur = 0;
    if (pf.width > 340 && levelConfig?.name) {
      ctx.fillStyle = 'rgba(165, 243, 252, 0.45)';
      ctx.font = `600 10px ${MONO_FONT}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(`SECTOR // ${String(levelConfig.name).toUpperCase()}`, pf.x + 10, pf.y + pf.height + 8);
    }

    ctx.restore();
  }

  /** @private — render patrolling lane blockers with patrolBounds rails */
  _drawBlockers(ctx, blockers, alpha) {
    if (!blockers || blockers.length === 0) return;

    ctx.save();
    for (const b of blockers) {
      const bx = lerp(b.prevX ?? b.x, b.x, alpha);
      const by = lerp(b.prevY ?? b.y, b.y, alpha);
      const hw = b.width / 2;
      const hh = b.height / 2;

      // Subtle lane warning strip across patrolBounds
      ctx.fillStyle = 'rgba(245, 158, 11, 0.05)';
      ctx.fillRect(
        b.patrolBounds.minX,
        by - hh - 4,
        b.patrolBounds.maxX - b.patrolBounds.minX,
        b.height + 8,
      );

      // Subtle patrol rail guide across patrolBounds
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.24)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.moveTo(b.patrolBounds.minX, by);
      ctx.lineTo(b.patrolBounds.maxX, by);
      ctx.stroke();
      ctx.setLineDash([]);

      // Bound endpoint ticks
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
      ctx.beginPath();
      ctx.moveTo(b.patrolBounds.minX, by - 5);
      ctx.lineTo(b.patrolBounds.minX, by + 5);
      ctx.moveTo(b.patrolBounds.maxX, by - 5);
      ctx.lineTo(b.patrolBounds.maxX, by + 5);
      ctx.stroke();

      // Armored blocker body
      ctx.fillStyle = '#0f172a';
      ctx.strokeStyle = PALETTE.amber;
      ctx.lineWidth = 1.6;
      ctx.shadowColor = 'rgba(245, 158, 11, 0.35)';
      ctx.shadowBlur = 10;
      roundedRectPath(ctx, bx - hw, by - hh, b.width, b.height, 4);
      ctx.fill();
      ctx.stroke();
      ctx.shadowBlur = 0;

      // Inner warning stripes
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.42)';
      ctx.lineWidth = 1.5;
      for (let sx = -hw + 12; sx < hw - 8; sx += 18) {
        ctx.beginPath();
        ctx.moveTo(bx + sx, by + hh - 3);
        ctx.lineTo(bx + sx + 6, by - hh + 3);
        ctx.stroke();
      }

      // Glowing endcaps
      ctx.fillStyle = PALETTE.amber;
      ctx.fillRect(bx - hw + 2, by - hh + 3, 3, b.height - 6);
      ctx.fillRect(bx + hw - 5, by - hh + 3, 3, b.height - 6);

      // Distinct center diamond/star shape marker for colorblind accessibility
      ctx.fillStyle = PALETTE.goldBright;
      ctx.beginPath();
      ctx.moveTo(bx, by - 5);
      ctx.lineTo(bx + 5, by);
      ctx.lineTo(bx, by + 5);
      ctx.lineTo(bx - 5, by);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  /** @private — faint targeting line from Catcher to activeTargetID */
  _drawTargetLink(ctx, player, valuables, activeTargetID, alpha) {
    if (!activeTargetID || valuables.length === 0) return;
    const target = valuables.find((v) => v.id === activeTargetID);
    if (!target || target.y < 0) return;

    const px = lerp(player.prevX ?? player.x, player.x, alpha);
    const py = lerp(player.prevY ?? player.y, player.y, alpha);
    const tx = lerp(target.prevX ?? target.x, target.x, alpha);
    const ty = lerp(target.prevY ?? target.y, target.y, alpha);

    ctx.save();
    ctx.strokeStyle = target.kind === 'comet' ? 'rgba(34, 211, 238, 0.2)' : 'rgba(251, 191, 36, 0.2)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    ctx.moveTo(px, py - player.height * 0.4);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  /** @private — render valuable space objects with TTL arcs, matched prompt prefixes, and lock reticle */
  _drawValuables(ctx, valuables, activeTargetID, typingBuffer, bufferLocked, alpha, time) {
    if (!valuables || valuables.length === 0) return;

    const bufferUpper = typingBuffer ? typingBuffer.toUpperCase() : '';

    for (const item of valuables) {
      const ex = lerp(item.prevX ?? item.x, item.x, alpha);
      const ey = lerp(item.prevY ?? item.y, item.y, alpha);
      const erot = lerp(item.prevRotation ?? item.rotation, item.rotation, alpha);
      const isActive = item.id === activeTargetID;
      const promptUpper = (item.promptText || '').toUpperCase();
      const matchesPrefix = bufferUpper.length > 0 && promptUpper.startsWith(bufferUpper);
      const dimmed = bufferUpper.length > 0 && !matchesPrefix && !isActive;
      const ttlRatio = item.maxTtl > 0 ? Math.max(0, Math.min(1, item.ttl / item.maxTtl)) : 1;

      ctx.save();
      ctx.translate(ex, ey);
      if (dimmed) ctx.globalAlpha = 0.45;

      // Token geometry
      ctx.save();
      if (item.kind === 'comet') {
        this._drawCyanCometToken(ctx, item.radius, time);
      } else {
        this._drawGoldStarToken(ctx, item.radius, erot, time);
      }
      ctx.restore();

      // Thin TTL drain arc around token
      const arcR = item.radius + 9;
      ctx.strokeStyle = ttlRatio < 0.32 ? PALETTE.amber : item.kind === 'comet' ? PALETTE.cyan : PALETTE.gold;
      ctx.globalAlpha = dimmed ? 0.25 : isActive ? 0.92 : 0.45;
      ctx.lineWidth = isActive ? 1.9 : 1.1;
      ctx.beginPath();
      ctx.arc(0, 0, arcR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ttlRatio);
      ctx.stroke();
      ctx.globalAlpha = dimmed ? 0.45 : 1;

      // Active target corner lock reticle (pulsing brackets when locked)
      if (isActive) {
        const pulse = bufferLocked ? 1 + 0.08 * Math.sin(time * 12) : 1;
        const box = (item.radius + 13) * pulse;
        const arm = 6;
        ctx.strokeStyle = bufferLocked
          ? PALETTE.goldBright
          : item.kind === 'comet'
            ? PALETTE.cyanBright
            : PALETTE.goldBright;
        ctx.lineWidth = bufferLocked ? 2 : 1.5;
        ctx.shadowColor = ctx.strokeStyle;
        ctx.shadowBlur = bufferLocked ? 10 : 4;
        for (const [sx, sy] of [
          [-1, -1],
          [1, -1],
          [-1, 1],
          [1, 1],
        ]) {
          ctx.beginPath();
          ctx.moveTo(sx * box, sy * (box - arm));
          ctx.lineTo(sx * box, sy * box);
          ctx.lineTo(sx * (box - arm), sy * box);
          ctx.stroke();
        }
        ctx.shadowBlur = 0;
      }

      // Crisp monospace promptText label with high-contrast backing & matched-prefix highlight
      if (promptUpper && ey > -10) {
        const fontSize = isActive ? 11.5 : 10;
        const labelY = item.radius + 15;
        ctx.font = `700 ${fontSize}px ${MONO_FONT}`;
        ctx.textBaseline = 'top';

        const fullW = typeof ctx.measureText === 'function' ? ctx.measureText(promptUpper).width : promptUpper.length * 7;
        ctx.fillStyle = 'rgba(2, 6, 18, 0.82)';
        roundedRectPath(ctx, -fullW / 2 - 5, labelY - 2, fullW + 10, fontSize + 4, 4);
        ctx.fill();

        if ((matchesPrefix || (isActive && bufferUpper.length > 0)) && promptUpper.startsWith(bufferUpper)) {
          const typed = promptUpper.slice(0, bufferUpper.length);
          const rest = promptUpper.slice(bufferUpper.length);
          const typedW = typeof ctx.measureText === 'function' ? ctx.measureText(typed).width : typed.length * 7;
          const startX = -fullW / 2;

          ctx.textAlign = 'left';
          ctx.fillStyle = '#ffffff';
          ctx.shadowColor = PALETTE.gold;
          ctx.shadowBlur = 10;
          ctx.fillText(typed, startX, labelY);

          ctx.shadowBlur = 0;
          ctx.fillStyle = item.kind === 'comet' ? PALETTE.cyanBright : PALETTE.goldBright;
          ctx.fillText(rest, startX + typedW, labelY);
        } else {
          ctx.textAlign = 'center';
          ctx.fillStyle = isActive
            ? item.kind === 'comet'
              ? PALETTE.cyanBright
              : PALETTE.goldBright
            : 'rgba(226, 232, 240, 0.85)';
          ctx.fillText(promptUpper, 0, labelY);
        }
      }

      ctx.restore();
    }
  }

  /** @private — render active tracker beams snapping to collected targets */
  _drawBeams(ctx, beams) {
    if (!beams || beams.length === 0) return;

    ctx.save();
    for (const beam of beams) {
      const ratio = Math.max(0, beam.life / beam.maxLife);
      const easeOut = 1 - ratio;

      // Outer luminous aura
      ctx.globalAlpha = ratio * 0.45;
      ctx.strokeStyle = beam.color;
      ctx.lineWidth = 14 * ratio + 2;
      ctx.lineCap = 'round';
      ctx.shadowColor = beam.color;
      ctx.shadowBlur = 22;
      ctx.beginPath();
      ctx.moveTo(beam.fromX, beam.fromY);
      ctx.lineTo(beam.toX, beam.toY);
      ctx.stroke();

      // Core energy beam
      ctx.globalAlpha = ratio * 0.92;
      ctx.strokeStyle = beam.color;
      ctx.lineWidth = 4.5 * ratio + 1;
      ctx.beginPath();
      ctx.moveTo(beam.fromX, beam.fromY);
      ctx.lineTo(beam.toX, beam.toY);
      ctx.stroke();

      // Crisp white filament
      ctx.shadowBlur = 0;
      ctx.globalAlpha = ratio;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(1, 2 * ratio);
      ctx.beginPath();
      ctx.moveTo(beam.fromX, beam.fromY);
      ctx.lineTo(beam.toX, beam.toY);
      ctx.stroke();

      // Expanding capture ring at target anchor
      const ringR = 12 + easeOut * 42;
      ctx.globalAlpha = ratio * 0.85;
      ctx.strokeStyle = beam.color;
      ctx.lineWidth = 2 * ratio + 0.5;
      ctx.beginPath();
      ctx.arc(beam.toX, beam.toY, ringR, 0, Math.PI * 2);
      ctx.stroke();

      // Small emitter flare on Catcher cradle
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(beam.fromX, beam.fromY, 4 + 6 * ratio, 0, Math.PI * 2);
      ctx.fill();

      // Traveling glowing sparks along the tractor beam
      for (let i = 0; i < 4; i++) {
        const phase = (easeOut * 1.4 + i * 0.24) % 1;
        const sx = lerp(beam.fromX, beam.toX, phase);
        const sy = lerp(beam.fromY, beam.toY, phase);
        ctx.globalAlpha = ratio * 0.9;
        ctx.fillStyle = i % 2 === 0 ? '#ffffff' : beam.color;
        ctx.beginPath();
        ctx.arc(sx, sy, 2.2 * ratio + 1, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  /** @private — render expanding repulsor / evade shockwave pulses */
  _drawPulses(ctx, pulses) {
    if (!pulses || pulses.length === 0) return;

    ctx.save();
    for (const pulse of pulses) {
      const ratio = Math.max(0, pulse.life / pulse.maxLife);

      ctx.globalAlpha = ratio * 0.8;
      ctx.strokeStyle = pulse.color;
      ctx.lineWidth = 3 * ratio + 1;
      ctx.shadowColor = pulse.color;
      ctx.shadowBlur = 18;
      ctx.beginPath();
      ctx.arc(pulse.x, pulse.y, pulse.radius, 0, Math.PI * 2);
      ctx.stroke();

      // Secondary inner dashed arc ring
      ctx.shadowBlur = 0;
      ctx.globalAlpha = ratio * 0.45;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([8, 10]);
      ctx.beginPath();
      ctx.arc(pulse.x, pulse.y, Math.max(8, pulse.radius * 0.82), 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  /** @private — render warning amber/red debris tokens */
  _drawDebris(ctx, debris, alpha, time) {
    if (!debris || debris.length === 0) return;

    for (const deb of debris) {
      const ex = lerp(deb.prevX ?? deb.x, deb.x, alpha);
      const ey = lerp(deb.prevY ?? deb.y, deb.y, alpha);
      const erot = lerp(deb.prevRotation ?? deb.rotation, deb.rotation, alpha);

      // Subtle incoming trajectory line for fast debris
      const speed = Math.hypot(deb.vx || 0, deb.vy || 0);
      if (speed > 185 && deb.deflectedTimer <= 0) {
        const lookAhead = 0.55;
        ctx.save();
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.28)';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([4, 6]);
        ctx.beginPath();
        ctx.moveTo(ex, ey);
        ctx.lineTo(ex + (deb.vx || 0) * lookAhead, ey + (deb.vy || 0) * lookAhead);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }

      ctx.save();
      ctx.translate(ex, ey);
      this._drawDebrisToken(ctx, deb.radius, erot, time);

      // Deflected cyan safe-halo when repulsed away from the craft's path
      if (deb.deflectedTimer > 0) {
        ctx.strokeStyle = PALETTE.cyanBright;
        ctx.lineWidth = 2;
        ctx.shadowColor = PALETTE.cyan;
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(0, 0, deb.radius + 7, 0, Math.PI * 2);
        ctx.stroke();
        ctx.shadowBlur = 0;
      }

      ctx.restore();
    }
  }

  /** @private — glowing gold valuable star asset */
  _drawGoldStarToken(ctx, r, rotation, time) {
    const pulse = 0.85 + 0.15 * Math.sin(time * 5 + rotation);

    // Soft gold outer ring
    ctx.save();
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.36)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.28 * pulse, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.rotate(rotation);

    // Radiant star silhouette
    ctx.fillStyle = PALETTE.gold;
    ctx.shadowColor = PALETTE.gold;
    ctx.shadowBlur = 16;
    ctx.beginPath();
    const spikes = 4;
    for (let i = 0; i < spikes * 2; i++) {
      const rad = i % 2 === 0 ? r * 1.05 : r * 0.4;
      const angle = (i * Math.PI) / spikes;
      const x = Math.cos(angle) * rad;
      const y = Math.sin(angle) * rad;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();

    // Bright inner core
    ctx.shadowBlur = 0;
    ctx.fillStyle = PALETTE.goldBright;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.32, 0, Math.PI * 2);
    ctx.fill();
  }

  /** @private — glowing cyan high-value comet asset */
  _drawCyanCometToken(ctx, r, time) {
    const tailLen = r * (3.1 + 0.35 * Math.sin(time * 9));

    // Luminous cyan plasma wake
    const tail = ctx.createLinearGradient(0, -tailLen, 0, r * 0.2);
    tail.addColorStop(0, 'transparent');
    tail.addColorStop(0.65, 'rgba(34, 211, 238, 0.32)');
    tail.addColorStop(1, 'rgba(165, 243, 252, 0.85)');
    ctx.fillStyle = tail;
    ctx.beginPath();
    ctx.moveTo(-r * 0.68, 0);
    ctx.lineTo(0, -tailLen);
    ctx.lineTo(r * 0.68, 0);
    ctx.closePath();
    ctx.fill();

    // Thin orbital diamond frame
    ctx.save();
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.6)';
    ctx.lineWidth = 1.4;
    ctx.shadowColor = PALETTE.cyan;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.moveTo(0, -r * 1.2);
    ctx.lineTo(r * 1.15, 0);
    ctx.lineTo(0, r * 1.2);
    ctx.lineTo(-r * 1.15, 0);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();

    // Glowing cyan core
    ctx.fillStyle = PALETTE.cyan;
    ctx.shadowColor = PALETTE.cyan;
    ctx.shadowBlur = 16;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.72, 0, Math.PI * 2);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.fillStyle = PALETTE.cyanBright;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.34, 0, Math.PI * 2);
    ctx.fill();
  }

  /** @private — warning amber / red debris token */
  _drawDebrisToken(ctx, r, rotation, time) {
    const pulse = 0.55 + 0.45 * Math.sin(time * 12 + rotation);

    // Pulsing warning ring (amber/red dashed halo)
    ctx.save();
    ctx.rotate(-time * 1.5);
    ctx.strokeStyle = pulse > 0.78 ? PALETTE.danger : PALETTE.amber;
    ctx.globalAlpha = 0.45 + pulse * 0.4;
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.26, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();

    ctx.rotate(rotation);

    // Jagged dark-iron debris core with warning red/amber border
    ctx.fillStyle = PALETTE.debrisCore;
    ctx.strokeStyle = PALETTE.danger;
    ctx.lineWidth = 2.2;
    ctx.shadowColor = PALETTE.danger;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    const sides = 7;
    for (let i = 0; i < sides; i++) {
      const angle = (i / sides) * Math.PI * 2;
      const wobble = i % 2 === 0 ? 1.04 : 0.74;
      const x = Math.cos(angle) * r * wobble;
      const y = Math.sin(angle) * r * wobble;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Inner amber warning X emblem
    ctx.shadowBlur = 0;
    ctx.strokeStyle = PALETTE.amber;
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    const xArm = r * 0.34;
    ctx.beginPath();
    ctx.moveTo(-xArm, -xArm);
    ctx.lineTo(xArm, xArm);
    ctx.moveTo(xArm, -xArm);
    ctx.lineTo(-xArm, xArm);
    ctx.stroke();
  }

  /** @private — sleek deep-space catcher craft */
  _drawPlayer(ctx, player, accent, time, alpha, invulnTimer = 0) {
    const halfW = player.width / 2;
    const halfH = player.height / 2;
    const px = lerp(player.prevX ?? player.x, player.x, alpha);
    const py = lerp(player.prevY ?? player.y, player.y, alpha);
    const tilt = Math.max(-0.16, Math.min(0.16, player.vx * 0.00028));

    // Brief i-frame flicker after debris collision
    if (invulnTimer > 0 && Math.floor(time * 18) % 2 === 0) {
      ctx.save();
      ctx.globalAlpha = 0.45;
    } else {
      ctx.save();
    }
    ctx.translate(px, py);
    ctx.rotate(tilt);

    // Dual thruster plumes
    const pulse = 0.8 + 0.2 * Math.sin(time * 28);
    for (const offset of [-halfW * 0.38, halfW * 0.38]) {
      const thrust = ctx.createRadialGradient(offset, halfH + 3, 1, offset, halfH + 7, 16 * pulse);
      thrust.addColorStop(0, PALETTE.cyanBright);
      thrust.addColorStop(0.45, `${accent}aa`);
      thrust.addColorStop(1, 'transparent');
      ctx.fillStyle = thrust;
      ctx.beginPath();
      ctx.arc(offset, halfH + 7, 16 * pulse, 0, Math.PI * 2);
      ctx.fill();
    }

    // Outer hull chassis
    ctx.fillStyle = PALETTE.playerPlate;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-halfW, -halfH * 0.62);
    ctx.quadraticCurveTo(0, halfH * 0.32, halfW, -halfH * 0.62);
    ctx.lineTo(halfW * 0.72, halfH);
    ctx.lineTo(-halfW * 0.72, halfH);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Inner bright metallic trim
    ctx.fillStyle = PALETTE.playerHull;
    ctx.globalAlpha = 0.18;
    ctx.beginPath();
    ctx.moveTo(-halfW * 0.68, halfH * 0.35);
    ctx.lineTo(halfW * 0.68, halfH * 0.35);
    ctx.lineTo(halfW * 0.54, halfH * 0.78);
    ctx.lineTo(-halfW * 0.54, halfH * 0.78);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;

    // Glowing cyan catcher rim
    ctx.strokeStyle = PALETTE.cyanBright;
    ctx.lineWidth = 2.6;
    ctx.shadowColor = accent;
    ctx.shadowBlur = 14;
    ctx.beginPath();
    ctx.moveTo(-halfW * 0.94, -halfH * 0.55);
    ctx.quadraticCurveTo(0, halfH * 0.2, halfW * 0.94, -halfH * 0.55);
    ctx.stroke();

    // Gold wing tip pips & center beacon
    ctx.shadowColor = PALETTE.gold;
    ctx.shadowBlur = 8;
    ctx.fillStyle = PALETTE.gold;
    ctx.beginPath();
    ctx.arc(0, halfH * 0.48, 2.8, 0, Math.PI * 2);
    ctx.arc(-halfW * 0.94, -halfH * 0.55, 2.4, 0, Math.PI * 2);
    ctx.arc(halfW * 0.94, -halfH * 0.55, 2.4, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  /** @private */
  _drawParticles(ctx, particles, alpha) {
    if (!particles || particles.length === 0) return;

    for (const p of particles) {
      const px = lerp(p.prevX ?? p.x, p.x, alpha);
      const py = lerp(p.prevY ?? p.y, p.y, alpha);
      const ratio = Math.max(0, p.life / p.maxLife);
      ctx.globalAlpha = ratio;
      ctx.fillStyle = p.color;
      ctx.shadowColor = p.color;
      ctx.shadowBlur = 6;
      ctx.beginPath();
      ctx.arc(px, py, p.size * (0.45 + ratio * 0.55), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  }

  /** @private — crisp monospace floating score / warning callouts */
  _drawPopups(ctx, popups, alpha) {
    if (!popups || popups.length === 0) return;

    ctx.save();
    ctx.font = `700 14px ${MONO_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (const pop of popups) {
      const px = lerp(pop.prevX ?? pop.x, pop.x, alpha);
      const py = lerp(pop.prevY ?? pop.y, pop.y, alpha);
      const ratio = Math.max(0, pop.life / pop.maxLife);

      ctx.globalAlpha = ratio;
      ctx.shadowColor = pop.color;
      ctx.shadowBlur = 10;
      ctx.fillStyle = pop.color;
      ctx.fillText(pop.text, px, py);
    }

    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  /** @private — developer hitbox & patrolBounds overlay */
  _drawDebugHitboxes(ctx, state, alpha) {
    ctx.save();
    ctx.lineWidth = 1.25;

    // Catcher collision circle
    const px = lerp(state.player.prevX ?? state.player.x, state.player.x, alpha);
    const py = lerp(state.player.prevY ?? state.player.y, state.player.y, alpha);
    ctx.strokeStyle = '#4ade80';
    ctx.beginPath();
    ctx.arc(px, py, state.player.radius || 34, 0, Math.PI * 2);
    ctx.stroke();

    // Valuables circles
    ctx.strokeStyle = '#fde047';
    for (const v of state.valuables || []) {
      const vx = lerp(v.prevX ?? v.x, v.x, alpha);
      const vy = lerp(v.prevY ?? v.y, v.y, alpha);
      ctx.beginPath();
      ctx.arc(vx, vy, v.radius, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Debris circles
    ctx.strokeStyle = '#fb7185';
    for (const d of state.debris || []) {
      const dx = lerp(d.prevX ?? d.x, d.x, alpha);
      const dy = lerp(d.prevY ?? d.y, d.y, alpha);
      ctx.beginPath();
      ctx.arc(dx, dy, d.radius, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Blockers AABB
    ctx.strokeStyle = '#f59e0b';
    for (const b of state.blockers || []) {
      const bx = lerp(b.prevX ?? b.x, b.x, alpha);
      const by = lerp(b.prevY ?? b.y, b.y, alpha);
      ctx.strokeRect(bx - b.width / 2, by - b.height / 2, b.width, b.height);
    }

    ctx.restore();
  }
}
