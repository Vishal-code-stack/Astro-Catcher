/**
 * main.js
 * Application entry point for Astro Catcher (Phase 6).
 * Composes AudioManager, Renderer, and GameEngine, maps all 8 states to DOM
 * overlays, and captures normalized typing input, Backspace, ESC buffer clear,
 * arrow steering, and mouse-click target focus.
 */

import { AudioManager } from './audio.js';
import { GameEngine, GameState, isIntroState, isPlayingState } from './engine.js';
import { Renderer } from './render.js';

function getElement(id) {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element: #${id}`);
  }
  return el;
}

function bootstrap() {
  const canvas = /** @type {HTMLCanvasElement} */ (getElement('game-canvas'));

  const ui = {
    hud: getElement('hud'),
    hudTelemetry: getElement('hud-telemetry'),
    hudBuffer: getElement('hud-buffer'),
    hudBufferMode: getElement('hud-buffer-mode'),
    hudBufferTyped: getElement('hud-buffer-typed'),
    hudBufferRest: getElement('hud-buffer-rest'),
    btnRepulsor: /** @type {HTMLButtonElement} */ (getElement('btn-repulsor')),
    hudRepulsorStatus: getElement('hud-repulsor-status'),

    hudScore: getElement('hud-score'),
    hudGoal: getElement('hud-goal'),
    hudLevel: getElement('hud-level'),
    hudTimerPill: getElement('hud-timer-pill'),
    hudTimer: getElement('hud-timer'),
    hudState: getElement('hud-state'),
    hudCombo: getElement('hud-combo'),
    hudHull: getElement('hud-hull'),
    hudHullFill: getElement('hud-hull-fill'),
    hudLives: getElement('hud-lives'),
    hudTargetId: getElement('hud-target-id'),
    hudTargetPrompt: getElement('hud-target-prompt'),
    hudCountValuables: getElement('hud-count-valuables'),
    hudCountDebris: getElement('hud-count-debris'),
    hudCountBlockers: getElement('hud-count-blockers'),

    overlayMenu: getElement('overlay-menu'),
    overlayIntro: getElement('overlay-intro'),
    overlayPause: getElement('overlay-pause'),
    overlayWin: getElement('overlay-win'),
    overlayLose: getElement('overlay-lose'),

    introEyebrow: getElement('intro-eyebrow'),
    introHeading: getElement('intro-heading'),
    introSummary: getElement('intro-summary'),
    introProgressBar: getElement('intro-progress-bar'),
    introLockLabel: getElement('intro-lock-label'),

    pauseEyebrow: getElement('pause-eyebrow'),
    winScore: getElement('win-score'),
    winAccuracy: getElement('win-accuracy'),
    winCaught: getElement('win-caught'),
    winCombo: getElement('win-combo'),
    loseReason: getElement('lose-reason'),
    finalScore: getElement('final-score'),
    finalCaught: getElement('final-caught'),
    finalCombo: getElement('final-combo'),
    finalLevel: getElement('final-level'),
    statusText: getElement('status-text'),

    btnStart: /** @type {HTMLButtonElement} */ (getElement('btn-start')),
    btnMenuMute: getElement('btn-menu-mute'),
    btnHudRestart: /** @type {HTMLButtonElement} */ (getElement('btn-hud-restart')),
    btnMute: getElement('btn-mute'),
    btnPause: /** @type {HTMLButtonElement} */ (getElement('btn-pause')),

    btnDeploy: /** @type {HTMLButtonElement} */ (getElement('btn-deploy')),
    btnIntroMenu: /** @type {HTMLButtonElement} */ (getElement('btn-intro-menu')),

    btnResume: /** @type {HTMLButtonElement} */ (getElement('btn-resume')),
    btnRestart: /** @type {HTMLButtonElement} */ (getElement('btn-restart')),
    btnQuit: /** @type {HTMLButtonElement} */ (getElement('btn-quit')),

    btnPlayAgain: /** @type {HTMLButtonElement} */ (getElement('btn-play-again')),
    btnWinMenu: /** @type {HTMLButtonElement} */ (getElement('btn-win-menu')),

    btnRetry: /** @type {HTMLButtonElement} */ (getElement('btn-retry')),
    btnGoMenu: /** @type {HTMLButtonElement} */ (getElement('btn-go-menu')),

    debugOverlay: getElement('debug-overlay'),
    debugReadout: getElement('debug-readout'),
    btnDebugToggle: getElement('btn-debug-toggle'),
    btnDebugHitboxes: getElement('btn-debug-hitboxes'),
    btnDbgL1Win: getElement('btn-dbg-l1-win'),
    btnDbgL2Win: getElement('btn-dbg-l2-win'),
    btnDbgLoseHull: getElement('btn-dbg-lose-hull'),
    btnDbgLoseTime: getElement('btn-dbg-lose-time'),
  };

  const audio = new AudioManager();
  const renderer = new Renderer(canvas);

  const syncMuteButtons = () => {
    const muted = audio.muted;
    ui.btnMute.textContent = muted ? '🔇' : '🔊';
    ui.btnMute.setAttribute('aria-pressed', String(muted));
    ui.btnMenuMute.textContent = muted ? 'Sound: Off' : 'Sound: On';
    ui.btnMenuMute.setAttribute('aria-pressed', String(muted));
  };

  const toggleOverlay = (el, visible) => {
    el.classList.toggle('hidden', !visible);
  };

  const syncTransitionLockUI = ({ locked, progress, phase, remaining }) => {
    ui.introProgressBar.style.width = `${Math.round(progress * 100)}%`;

    if (isIntroState(phase)) {
      ui.btnDeploy.disabled = locked;
      ui.btnIntroMenu.disabled = locked;
      if (locked) {
        ui.introLockLabel.textContent = `INPUT LOCKED • ${remaining.toFixed(1)}s`;
        ui.introLockLabel.classList.remove('is-ready');
      } else {
        ui.introLockLabel.textContent = 'SYSTEMS READY • DEPLOY OR PRESS ENTER';
        ui.introLockLabel.classList.add('is-ready');
      }
    } else if (phase === GameState.PAUSED) {
      ui.btnResume.disabled = locked;
      ui.btnRestart.disabled = locked;
      ui.btnQuit.disabled = locked;
    } else if (phase === GameState.WIN) {
      ui.btnPlayAgain.disabled = locked;
      ui.btnWinMenu.disabled = locked;
    } else if (phase === GameState.LOSE) {
      ui.btnRetry.disabled = locked;
      ui.btnGoMenu.disabled = locked;
    } else {
      ui.btnDeploy.disabled = false;
      ui.btnResume.disabled = false;
      ui.btnPlayAgain.disabled = false;
      ui.btnRetry.disabled = false;
    }

    ui.btnPause.disabled = locked && isPlayingState(phase);
  };

  const engine = new GameEngine({
    renderer,
    audio,
    onStateChange(phase, snapshot) {
      const showHud =
        isIntroState(phase) || isPlayingState(phase) || phase === GameState.PAUSED;
      const showLiveBars = isPlayingState(phase) || phase === GameState.PAUSED;

      toggleOverlay(ui.hud, showHud);
      toggleOverlay(ui.hudTelemetry, showLiveBars);
      toggleOverlay(ui.hudBuffer, showLiveBars);
      toggleOverlay(ui.overlayMenu, phase === GameState.TITLE);
      toggleOverlay(ui.overlayIntro, isIntroState(phase));
      toggleOverlay(ui.overlayPause, phase === GameState.PAUSED);
      toggleOverlay(ui.overlayWin, phase === GameState.WIN);
      toggleOverlay(ui.overlayLose, phase === GameState.LOSE);

      ui.hudState.textContent = phase;

      if (isIntroState(phase)) {
        const sector = String(snapshot.level).padStart(2, '0');
        ui.introEyebrow.textContent = `Sector ${sector} Briefing // ${phase}`;
        ui.introHeading.textContent = String(snapshot.levelConfig.name).toUpperCase();
        ui.introSummary.innerHTML =
          phase === GameState.L1_INTRO
            ? `Reach <strong>${snapshot.levelConfig.targetScore}</strong> points to unlock Sector 02.`
            : `Final sector. Reach <strong>${snapshot.levelConfig.targetScore}</strong> points to secure victory.`;
      }

      if (phase === GameState.PAUSED) {
        ui.pauseEyebrow.textContent = `Hold // ${snapshot.pausedFrom || 'ACTIVE'}`;
      }

      if (phase === GameState.WIN) {
        ui.winScore.textContent = String(snapshot.score);
        ui.winAccuracy.textContent = `${snapshot.accuracy ?? 100}%`;
        ui.winCaught.textContent = String(snapshot.objectsCaught ?? 0);
        ui.winCombo.textContent = String(snapshot.bestCombo ?? 0);
      }

      if (phase === GameState.LOSE) {
        ui.loseReason.textContent = snapshot.failureReason || 'Hull Depleted';
        ui.finalScore.textContent = String(snapshot.score);
        ui.finalCaught.textContent = String(snapshot.objectsCaught ?? 0);
        ui.finalCombo.textContent = String(snapshot.bestCombo ?? 0);
        ui.finalLevel.textContent = String(snapshot.level);
      }
    },
    onHudChange(hud) {
      ui.hudScore.textContent = String(hud.score);
      ui.hudGoal.textContent = String(hud.goal);
      ui.hudLevel.textContent = String(hud.level);
      ui.hudLives.textContent = String(hud.lives);
      if (hud.phase) ui.hudState.textContent = hud.phase;

      // Combo & Hull integrity readout
      const combo = hud.combo ?? 0;
      const mult = hud.comboMultiplier ?? 1;
      ui.hudCombo.textContent = mult > 1 ? `${combo} (${mult}x)` : String(combo);

      const hull = hud.hull ?? 100;
      ui.hudHull.textContent = `${hull}%`;
      ui.hudHullFill.style.width = `${Math.max(0, Math.min(100, hull))}%`;
      const isWarn = hull <= 60 && hull > 30;
      const isCrit = hull <= 30;
      ui.hudHull.classList.toggle('is-warn', isWarn);
      ui.hudHull.classList.toggle('is-crit', isCrit);
      ui.hudHullFill.classList.toggle('is-warn', isWarn);
      ui.hudHullFill.classList.toggle('is-crit', isCrit);

      // Level 2 countdown timer
      const hasTimer = hud.timeRemaining !== null && hud.timeRemaining !== undefined;
      ui.hudTimerPill.classList.toggle('hidden', !hasTimer);
      if (hasTimer) {
        const secs = Math.max(0, Math.ceil(hud.timeRemaining));
        ui.hudTimer.textContent = `${secs}s`;
        ui.hudTimer.classList.toggle('is-warn', secs <= 20 && secs > 10);
        ui.hudTimer.classList.toggle('is-crit', secs <= 10);
      }

      ui.hudTargetId.textContent = hud.activeTargetID || 'SCANNING';
      ui.hudTargetPrompt.textContent = hud.activePrompt || '---';
      ui.hudCountValuables.textContent = String(hud.valuableCount ?? 0);
      ui.hudCountDebris.textContent = String(hud.debrisCount ?? 0);
      ui.hudCountBlockers.textContent = String(hud.blockerCount ?? 0);

      // Update active typing buffer readout, command mode, and repulsor chip
      const typed = hud.typingBuffer || '';
      const activeCmd = hud.activeCommand || '';
      const prompt = (activeCmd || hud.activePrompt || '').toUpperCase();
      const rest = prompt && prompt.startsWith(typed) ? prompt.slice(typed.length) : prompt;

      ui.hudBufferTyped.textContent = typed;
      ui.hudBufferRest.textContent = typed ? rest : prompt || 'TYPE TO LOCK';

      const isLocked = Boolean(hud.bufferLocked || hud.manualFocus);
      const isError = hud.lastKeyStatus === 'miss';
      const isPenalty = hud.lastKeyStatus === 'penalty';
      const isCmd = Boolean(activeCmd);

      ui.hudBuffer.classList.toggle('is-locked', isLocked && !isError && !isPenalty && !isCmd);
      ui.hudBuffer.classList.toggle('is-cmd', isCmd && !isError && !isPenalty);
      ui.hudBuffer.classList.toggle('is-error', isError);
      ui.hudBuffer.classList.toggle('is-penalty', isPenalty);

      ui.hudBufferMode.textContent = isError
        ? 'MISS'
        : isPenalty
          ? 'HULL!'
          : isCmd
            ? 'CMD'
            : hud.manualFocus
              ? 'FOCUS'
              : hud.bufferLocked
                ? 'LOCKED'
                : 'AUTO';

      const repelCd = hud.repulsorCooldown || 0;
      ui.btnRepulsor.disabled = repelCd > 0 || !isPlayingState(hud.phase);
      ui.hudRepulsorStatus.textContent = repelCd > 0 ? `${repelCd.toFixed(1)}s` : 'RDY';
    },
    onTransitionLock: syncTransitionLockUI,
    onStatus(text) {
      ui.statusText.textContent = text;
    },
    onTelemetry() {
      syncDebugOverlay();
    },
  });

  const syncDebugOverlay = () => {
    if (!engine.state.debugMode) return;
    const s = engine.state;
    const h = s.hud;
    ui.debugReadout.textContent = [
      `PHASE: ${s.phase} | LVL: ${s.level}`,
      `LOCK : ${s.inputLocked ? 'YES' : 'NO'} (${s.transitionLockRemaining.toFixed(2)}s)`,
      `TGT  : ${h.activeTargetID || 'NONE'} [${h.activePrompt || '---'}]`,
      `BUF  : "${s.typingBuffer}" (${s.bufferLocked ? 'LOCKED' : 'OPEN'})`,
      `ENT  : V=${s.valuables.length} D=${s.debris.length} B=${s.blockers.length} P=${s.particles.length}`,
      `HUD  : SCR=${h.score} HULL=${h.hull}% CMB=${h.combo} (${h.comboMultiplier}x)`,
    ].join('\n');
  };

  const handleDebugToggle = () => {
    const active = engine.toggleDebug();
    toggleOverlay(ui.debugOverlay, active);
    syncDebugOverlay();
  };

  ui.btnDebugToggle.addEventListener('click', handleDebugToggle);
  ui.btnDebugHitboxes.addEventListener('click', () => {
    const on = engine.toggleHitboxes();
    ui.btnDebugHitboxes.textContent = on ? 'Hitboxes: On' : 'Hitboxes: Off';
  });
  ui.btnDbgL1Win.addEventListener('click', () => { engine.debugSimulateL1Win(); syncDebugOverlay(); });
  ui.btnDbgL2Win.addEventListener('click', () => { engine.debugSimulateL2Win(); syncDebugOverlay(); });
  ui.btnDbgLoseHull.addEventListener('click', () => { engine.debugSimulateLoseHull(); syncDebugOverlay(); });
  ui.btnDbgLoseTime.addEventListener('click', () => { engine.debugSimulateLoseTime(); syncDebugOverlay(); });

  const unlockAudio = () => audio.unlock();

  // ---- Button handlers ----
  const bindClick = (el, handler) => {
    el.addEventListener('click', () => {
      unlockAudio();
      const ok = handler();
      if (ok !== false) {
        audio.playClick();
      }
    });
  };

  bindClick(ui.btnStart, () => engine.startNewGame());
  bindClick(ui.btnDeploy, () => engine.confirmIntro());
  bindClick(ui.btnIntroMenu, () => engine.returnToTitle());

  bindClick(ui.btnPause, () => engine.togglePause());
  bindClick(ui.btnHudRestart, () => engine.startNewGame());
  bindClick(ui.btnResume, () => engine.resume());
  bindClick(ui.btnRestart, () => engine.startNewGame());
  bindClick(ui.btnQuit, () => engine.returnToTitle());

  bindClick(ui.btnPlayAgain, () => engine.startNewGame());
  bindClick(ui.btnWinMenu, () => engine.returnToTitle());

  bindClick(ui.btnRetry, () => engine.startNewGame());
  bindClick(ui.btnGoMenu, () => engine.returnToTitle());

  const handleMuteToggle = () => {
    unlockAudio();
    audio.toggleMute();
    syncMuteButtons();
    audio.playClick();
  };

  ui.btnMute.addEventListener('click', handleMuteToggle);
  ui.btnMenuMute.addEventListener('click', handleMuteToggle);
  ui.btnRepulsor.addEventListener('click', () => {
    unlockAudio();
    engine.triggerRepulsor();
  });

  // ---- Keyboard controls (typing buffer, Backspace, ESC clear, Arrow steer) ----
  window.addEventListener('keydown', (event) => {
    // Guard against IME / dead-key composition glitches.
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Dead') {
      return;
    }

    unlockAudio();

    const hasModifier = event.ctrlKey || event.metaKey || event.altKey;
    const rawKey = event.key;
    const key = rawKey.toLowerCase();
    const playing = isPlayingState(engine.state.phase);

    // Prevent browser scrolling or navigating back on game keys.
    if (key === 'arrowleft' || key === 'arrowright' || key === ' ' || (playing && key === 'backspace')) {
      event.preventDefault();
    }

    // Toggle developer debug harness with F9.
    if (rawKey === 'F9' && !event.repeat) {
      event.preventDefault();
      handleDebugToggle();
      return;
    }

    // Ctrl+M / Cmd+M or M outside active gameplay toggles mute cleanly.
    if (key === 'm' && !event.repeat && (event.ctrlKey || event.metaKey || !playing)) {
      handleMuteToggle();
      return;
    }

    // Arrow keys steer the Catcher craft during gameplay (kept separate from A-Z typing).
    if (key === 'arrowleft') {
      engine.setDirectionalInput('left', true);
      return;
    }
    if (key === 'arrowright') {
      engine.setDirectionalInput('right', true);
      return;
    }

    // Escape clears the active typing buffer/lock first; otherwise toggles Pause.
    if (key === 'escape' && !event.repeat) {
      if (playing && engine.clearTypingBuffer()) {
        return;
      }
      engine.togglePause();
      return;
    }

    // P toggles Pause only outside active gameplay so typing words like "PULSE" never pauses.
    if (key === 'p' && !event.repeat && !playing && !hasModifier) {
      engine.togglePause();
      return;
    }

    // Active gameplay typing capture & Space repulsor pulse.
    if (playing && !hasModifier) {
      if (key === ' ' && !event.repeat) {
        engine.triggerRepulsor();
        return;
      }
      if (key === 'backspace') {
        engine.handleBackspace();
        return;
      }
      if (/^[a-z0-9]$/i.test(rawKey) && !event.repeat) {
        engine.handleTypeChar(rawKey);
        return;
      }
    }

    // Screen confirm key (Enter / Space) outside active gameplay (strict lock respected).
    if (!playing && (key === 'enter' || key === ' ') && !event.repeat && engine.isScreenActionAllowed()) {
      const phase = engine.state.phase;
      if (phase === GameState.TITLE || phase === GameState.WIN || phase === GameState.LOSE) {
        if (engine.startNewGame()) audio.playClick();
      } else if (isIntroState(phase)) {
        if (engine.confirmIntro()) audio.playClick();
      } else if (phase === GameState.PAUSED) {
        if (engine.resume()) audio.playClick();
      }
    }
  });

  window.addEventListener('keyup', (event) => {
    const key = event.key.toLowerCase();
    if (key === 'arrowleft') {
      engine.setDirectionalInput('left', false);
    } else if (key === 'arrowright') {
      engine.setDirectionalInput('right', false);
    }
  });

  // ---- Pointer / Touch controls: click focuses a specific object, move steers Catcher ----
  canvas.addEventListener('pointerdown', (event) => {
    unlockAudio();
    if (!engine.isGameplayInputAllowed()) return;

    const pos = renderer.viewportToWorld(event.clientX, event.clientY);
    // Attempt to lock focus onto a clicked valuable object first; fall back to steering.
    const focused = engine.focusObjectAt(pos.x, pos.y);
    if (!focused) {
      engine.setPointerX(pos.x);
    }
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!engine.isGameplayInputAllowed()) return;
    const pos = renderer.viewportToWorld(event.clientX, event.clientY);
    engine.setPointerX(pos.x);
  });

  // ---- Responsive resize, DPR watcher & tab visibility ----
  const appShell = getElement('app');
  const onResize = () => engine.handleResize();

  if (typeof window.ResizeObserver === 'function') {
    const resizeObserver = new window.ResizeObserver(onResize);
    resizeObserver.observe(appShell);
  }
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  renderer.watchDpr(() => engine.handleResize());

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      engine.forcePause();
    } else {
      engine.resetClock();
    }
  });

  window.addEventListener('blur', () => {
    engine.forcePause();
  });

  syncMuteButtons();
  engine.start();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
