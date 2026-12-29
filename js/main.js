/**
 * main.js
 * Application entry point for Astro Catcher (Phase 4).
 * Composes AudioManager, Renderer, and strict state-machine GameEngine,
 * maps all 8 states to overlays, and gates UI/keyboard input during transitions.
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
    hudScore: getElement('hud-score'),
    hudGoal: getElement('hud-goal'),
    hudLevel: getElement('hud-level'),
    hudState: getElement('hud-state'),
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
    finalScore: getElement('final-score'),
    finalLevel: getElement('final-level'),
    statusText: getElement('status-text'),

    btnStart: /** @type {HTMLButtonElement} */ (getElement('btn-start')),
    btnMenuMute: getElement('btn-menu-mute'),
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

  /** Enable/disable screen action buttons during transition lock windows. */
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

      toggleOverlay(ui.hud, showHud);
      toggleOverlay(ui.hudTelemetry, isPlayingState(phase) || phase === GameState.PAUSED);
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
      }

      if (phase === GameState.LOSE) {
        ui.finalScore.textContent = String(snapshot.score);
        ui.finalLevel.textContent = String(snapshot.level);
      }
    },
    onHudChange(hud) {
      ui.hudScore.textContent = String(hud.score);
      ui.hudGoal.textContent = String(hud.goal);
      ui.hudLevel.textContent = String(hud.level);
      ui.hudLives.textContent = String(hud.lives);
      if (hud.phase) ui.hudState.textContent = hud.phase;

      ui.hudTargetId.textContent = hud.activeTargetID || 'SCANNING';
      ui.hudTargetPrompt.textContent = hud.activePrompt || '---';
      ui.hudCountValuables.textContent = String(hud.valuableCount ?? 0);
      ui.hudCountDebris.textContent = String(hud.debrisCount ?? 0);
      ui.hudCountBlockers.textContent = String(hud.blockerCount ?? 0);
    },
    onTransitionLock: syncTransitionLockUI,
    onStatus(text) {
      ui.statusText.textContent = text;
    },
  });

  const unlockAudio = () => audio.unlock();

  // ---- Button handlers (gated cleanly through engine transition guards) ----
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

  // ---- Keyboard controls (strictly gated by state & transition locks) ----
  window.addEventListener('keydown', (event) => {
    unlockAudio();
    const key = event.key.toLowerCase();

    // Prevent browser scrolling on game keys.
    if (key === 'arrowleft' || key === 'arrowright' || key === ' ') {
      event.preventDefault();
    }

    // Audio toggle is always allowed.
    if (key === 'm' && !event.repeat) {
      handleMuteToggle();
      return;
    }

    // Pause toggle only allowed in PLAYING_L1, PLAYING_L2, or PAUSED (ignoring repeats/locks).
    if ((key === 'p' || key === 'escape') && !event.repeat) {
      engine.togglePause();
      return;
    }

    // Gameplay directional input is strictly locked outside unlocked PLAYING states.
    if (key === 'arrowleft' || key === 'a') {
      engine.setDirectionalInput('left', true);
      return;
    }
    if (key === 'arrowright' || key === 'd') {
      engine.setDirectionalInput('right', true);
      return;
    }

    // Screen confirm key (Enter / Space): ignore key repeats & enforce transition lock.
    if ((key === 'enter' || key === ' ') && !event.repeat && engine.isScreenActionAllowed()) {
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
    if (key === 'arrowleft' || key === 'a') {
      engine.setDirectionalInput('left', false);
    } else if (key === 'arrowright' || key === 'd') {
      engine.setDirectionalInput('right', false);
    }
  });

  // ---- Pointer / Touch controls (mapped into centered orbital playfield) ----
  const updatePointer = (clientX, clientY) => {
    if (!engine.isGameplayInputAllowed()) return;
    const pos = renderer.viewportToWorld(clientX, clientY);
    engine.setPointerX(pos.x);
  };

  canvas.addEventListener('pointerdown', (event) => {
    unlockAudio();
    updatePointer(event.clientX, event.clientY);
  });

  canvas.addEventListener('pointermove', (event) => {
    updatePointer(event.clientX, event.clientY);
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
    if (document.hidden && isPlayingState(engine.state.phase)) {
      engine.pause();
    } else if (!document.hidden) {
      engine.resetClock();
    }
  });

  syncMuteButtons();
  engine.start();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
