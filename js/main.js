/**
 * main.js
 * Application entry point for Astro Catcher.
 * Composes AudioManager, Renderer, and GameEngine, and wires DOM controls.
 */

import { AudioManager } from './audio.js';
import { GameEngine, GameState } from './engine.js';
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
    hudScore: getElement('hud-score'),
    hudGoal: getElement('hud-goal'),
    hudLevel: getElement('hud-level'),
    hudLives: getElement('hud-lives'),

    overlayMenu: getElement('overlay-menu'),
    overlayPause: getElement('overlay-pause'),
    overlayLevelComplete: getElement('overlay-level-complete'),
    overlayGameover: getElement('overlay-gameover'),

    levelCompleteEyebrow: getElement('level-complete-eyebrow'),
    levelCompleteSummary: getElement('level-complete-summary'),
    finalScore: getElement('final-score'),
    finalLevel: getElement('final-level'),
    statusText: getElement('status-text'),

    btnStart: getElement('btn-start'),
    btnMenuMute: getElement('btn-menu-mute'),
    btnMute: getElement('btn-mute'),
    btnPause: getElement('btn-pause'),
    btnResume: getElement('btn-resume'),
    btnRestart: getElement('btn-restart'),
    btnQuit: getElement('btn-quit'),
    btnNextLevel: getElement('btn-next-level'),
    btnLcMenu: getElement('btn-lc-menu'),
    btnRetry: getElement('btn-retry'),
    btnGoMenu: getElement('btn-go-menu'),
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

  const engine = new GameEngine({
    renderer,
    audio,
    onStateChange(phase, snapshot) {
      const inRun =
        phase === GameState.PLAYING ||
        phase === GameState.PAUSED ||
        phase === GameState.LEVEL_COMPLETE;

      toggleOverlay(ui.hud, inRun);
      toggleOverlay(ui.overlayMenu, phase === GameState.MENU);
      toggleOverlay(ui.overlayPause, phase === GameState.PAUSED);
      toggleOverlay(ui.overlayLevelComplete, phase === GameState.LEVEL_COMPLETE);
      toggleOverlay(ui.overlayGameover, phase === GameState.GAMEOVER);

      if (phase === GameState.LEVEL_COMPLETE) {
        ui.levelCompleteEyebrow.textContent = `Sector ${snapshot.level} Cleared`;
        ui.levelCompleteSummary.textContent = `${snapshot.levelConfig.name} complete with ${snapshot.score} points.`;
      }

      if (phase === GameState.GAMEOVER) {
        ui.finalScore.textContent = String(snapshot.score);
        ui.finalLevel.textContent = String(snapshot.level);
      }
    },
    onHudChange({ score, goal, level, lives }) {
      ui.hudScore.textContent = String(score);
      ui.hudGoal.textContent = String(goal);
      ui.hudLevel.textContent = String(level);
      ui.hudLives.textContent = String(lives);
    },
    onStatus(text) {
      ui.statusText.textContent = text;
    },
  });

  // Unlock Web Audio on first user interaction.
  const unlockAudio = () => audio.unlock();

  // ---- Button handlers ----
  const bindClick = (el, handler) => {
    el.addEventListener('click', () => {
      unlockAudio();
      audio.playClick();
      handler();
    });
  };

  bindClick(ui.btnStart, () => engine.startNewGame());
  bindClick(ui.btnRestart, () => engine.startNewGame());
  bindClick(ui.btnRetry, () => engine.startNewGame());
  bindClick(ui.btnResume, () => engine.resume());
  bindClick(ui.btnPause, () => engine.togglePause());
  bindClick(ui.btnQuit, () => engine.returnToMenu());
  bindClick(ui.btnLcMenu, () => engine.returnToMenu());
  bindClick(ui.btnGoMenu, () => engine.returnToMenu());
  bindClick(ui.btnNextLevel, () => engine.nextLevel());

  const handleMuteToggle = () => {
    unlockAudio();
    audio.toggleMute();
    syncMuteButtons();
    audio.playClick();
  };

  ui.btnMute.addEventListener('click', handleMuteToggle);
  ui.btnMenuMute.addEventListener('click', handleMuteToggle);

  // ---- Keyboard controls ----
  window.addEventListener('keydown', (event) => {
    unlockAudio();
    const key = event.key.toLowerCase();

    if (key === 'arrowleft' || key === 'a') {
      engine.setDirectionalInput('left', true);
    } else if (key === 'arrowright' || key === 'd') {
      engine.setDirectionalInput('right', true);
    } else if (key === 'p' || key === 'escape') {
      engine.togglePause();
    } else if (key === 'm') {
      handleMuteToggle();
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
    const pos = renderer.viewportToWorld(clientX, clientY);
    engine.setPointerX(pos.x);
  };

  canvas.addEventListener('pointerdown', (event) => {
    unlockAudio();
    updatePointer(event.clientX, event.clientY);
  });

  canvas.addEventListener('pointermove', (event) => {
    if (engine.state.phase === GameState.PLAYING) {
      updatePointer(event.clientX, event.clientY);
    }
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
    if (document.hidden && engine.state.phase === GameState.PLAYING) {
      engine.pause();
    } else if (!document.hidden) {
      engine.resetClock();
    }
  });

  // Initial sync & start loop.
  syncMuteButtons();
  engine.start();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
