/**
 * audio.js
 * Zero-dependency Web Audio API synthesizer & mute controller.
 * Unlocks safely on the first user gesture and persists mute preference.
 */

const STORAGE_KEY = 'astro_catcher_muted';

export class AudioManager {
  constructor() {
    /** @type {AudioContext | null} */
    this.ctx = null;
    /** @type {GainNode | null} */
    this.masterGain = null;
    this.masterVolume = 0.25;
    this.muted = this._loadMutePreference();
  }

  /**
   * Read saved mute setting without throwing in restricted storage contexts.
   * @returns {boolean}
   */
  _loadMutePreference() {
    try {
      return window.localStorage.getItem(STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  }

  /** @param {boolean} muted */
  _saveMutePreference(muted) {
    try {
      window.localStorage.setItem(STORAGE_KEY, String(muted));
    } catch {
      // Ignore storage errors (private browsing / sandboxed iframes).
    }
  }

  /**
   * Lazily create or resume the AudioContext (must be triggered by a user gesture).
   */
  unlock() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx) {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;
      this.masterGain.connect(this.ctx.destination);
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  /**
   * Toggle mute state and return the new value.
   * @returns {boolean}
   */
  toggleMute() {
    this.setMuted(!this.muted);
    return this.muted;
  }

  /** @param {boolean} value */
  setMuted(value) {
    this.muted = Boolean(value);
    this._saveMutePreference(this.muted);

    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.masterVolume,
        this.ctx.currentTime,
        0.02,
      );
    }
  }

  /**
   * Play a short synthesized tone envelope.
   * @param {Object} opts
   * @param {OscillatorType} [opts.type='sine']
   * @param {number} opts.startFreq
   * @param {number} [opts.endFreq]
   * @param {number} [opts.duration=0.14]
   * @param {number} [opts.gain=0.4]
   * @param {number} [opts.delay=0]
   */
  _tone({ type = 'sine', startFreq, endFreq = startFreq, duration = 0.14, gain = 0.4, delay = 0 }) {
    if (this.muted || !this.ctx || !this.masterGain || this.ctx.state !== 'running') {
      return;
    }

    const now = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(startFreq, now);
    if (endFreq !== startFreq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
    }

    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(gain, now + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(env);
    env.connect(this.masterGain);

    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  /**
   * Play a short muffled low-pass noise + sub-bass thud (no external audio files).
   * @param {number} [duration=0.22]
   * @param {number} [gain=0.35]
   */
  _muffledThud(duration = 0.22, gain = 0.35) {
    if (this.muted || !this.ctx || !this.masterGain || this.ctx.state !== 'running') {
      return;
    }

    const now = this.ctx.currentTime;

    // Sub-bass body drop
    const osc = this.ctx.createOscillator();
    const oscEnv = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(125, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + duration);
    oscEnv.gain.setValueAtTime(0.001, now);
    oscEnv.gain.linearRampToValueAtTime(gain, now + 0.01);
    oscEnv.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(oscEnv);
    oscEnv.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + duration + 0.02);

    // Filtered noise puff for hull crunch
    const sampleCount = Math.max(1, Math.floor(this.ctx.sampleRate * 0.14));
    const buffer = this.ctx.createBuffer(1, sampleCount, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / sampleCount);
    }

    const noise = this.ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(340, now);

    const noiseGain = this.ctx.createGain();
    noiseGain.gain.setValueAtTime(gain * 0.55, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(this.masterGain);
    noise.start(now);
  }

  // ---- Sound effect hooks (zero-dependency procedural synthesis) ----

  playClick() {
    this._tone({ type: 'triangle', startFreq: 520, endFreq: 680, duration: 0.055, gain: 0.22 });
  }

  /** Soft mechanical keypress click. */
  playTypeKey() {
    this._tone({ type: 'triangle', startFreq: 1150, endFreq: 480, duration: 0.026, gain: 0.11 });
    this._tone({ type: 'sine', startFreq: 320, endFreq: 180, duration: 0.02, gain: 0.08, delay: 0.004 });
  }

  playTypeError() {
    this._tone({ type: 'sawtooth', startFreq: 185, endFreq: 120, duration: 0.09, gain: 0.18 });
  }

  playTypeClear() {
    this._tone({ type: 'triangle', startFreq: 420, endFreq: 260, duration: 0.08, gain: 0.16 });
  }

  playTargetFocus() {
    this._tone({ type: 'sine', startFreq: 600, endFreq: 860, duration: 0.07, gain: 0.18 });
  }

  playTrackerBeam() {
    this._tone({ type: 'sine', startFreq: 480, endFreq: 1180, duration: 0.18, gain: 0.24 });
    this._tone({ type: 'triangle', startFreq: 960, endFreq: 1520, duration: 0.16, gain: 0.18, delay: 0.04 });
  }

  playRepulsor(deflectedCount = 0) {
    this._tone({ type: 'sawtooth', startFreq: 260, endFreq: 85, duration: 0.22, gain: 0.22 });
    this._tone({ type: 'sine', startFreq: 380, endFreq: 760, duration: 0.18, gain: 0.2, delay: 0.02 });
    if (deflectedCount > 0) {
      this._tone({ type: 'triangle', startFreq: 720, endFreq: 1080, duration: 0.12, gain: 0.22, delay: 0.08 });
    }
  }

  /** Rising harmonic chime on catch. */
  playCatch() {
    this._tone({ type: 'sine', startFreq: 523.25, endFreq: 659.25, duration: 0.11, gain: 0.26 });
    this._tone({ type: 'triangle', startFreq: 783.99, endFreq: 1046.5, duration: 0.14, gain: 0.2, delay: 0.045 });
  }

  /** Brighter rising harmonic arpeggio on high-value comet catch. */
  playBonus() {
    this._tone({ type: 'sine', startFreq: 587.33, endFreq: 880, duration: 0.11, gain: 0.26 });
    this._tone({ type: 'triangle', startFreq: 880, endFreq: 1174.66, duration: 0.14, gain: 0.22, delay: 0.045 });
    this._tone({ type: 'sine', startFreq: 1174.66, endFreq: 1567.98, duration: 0.16, gain: 0.16, delay: 0.09 });
  }

  playMiss() {
    this._tone({ type: 'sine', startFreq: 300, endFreq: 180, duration: 0.18, gain: 0.24 });
  }

  /** Muffled thud on debris collision. */
  playHazard() {
    this._muffledThud(0.24, 0.38);
  }

  /** Urgent radar beep for low countdown timer (final 10s). */
  playTimerWarn(critical = false) {
    const freq = critical ? 980 : 780;
    this._tone({ type: 'sine', startFreq: freq, endFreq: freq * 0.92, duration: 0.08, gain: 0.16 });
  }

  playLevelComplete() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, i) => {
      this._tone({ type: 'triangle', startFreq: freq, duration: 0.2, gain: 0.28, delay: i * 0.07 });
    });
  }

  playGameOver() {
    const notes = [330, 261.63, 196];
    notes.forEach((freq, i) => {
      this._tone({ type: 'sawtooth', startFreq: freq, endFreq: freq * 0.88, duration: 0.24, gain: 0.2, delay: i * 0.1 });
    });
  }
}
