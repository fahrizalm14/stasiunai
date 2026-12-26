// Small transient notification with a tone, an optional action (e.g. "Urungkan") and a close button.
// Text only, never markup. The timer pauses while the pointer or keyboard focus is on the toast.

import { createIcon } from './icons.js';

/** @typedef {'info' | 'success' | 'warning' | 'error'} ToastTone */

const TONE_ICONS = /** @type {Record<ToastTone, string>} */ ({
  info: 'info',
  success: 'check-circle',
  warning: 'alert-triangle',
  error: 'alert-circle',
});

/** @param {unknown} tone @returns {ToastTone} */
function normalizeTone(tone) {
  return typeof tone === 'string' && Object.hasOwn(TONE_ICONS, tone) ? /** @type {ToastTone} */ (tone) : 'info';
}

/** Prepare Web Audio on a user gesture so a later agent event can play the chime. */
function createRequestChime() {
  const AudioContext = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (!AudioContext) return () => {};
  let audio;
  function prepare() {
    try {
      audio ??= new AudioContext();
      if (audio.state === 'suspended') void audio.resume().catch(() => {});
    } catch { /* The toast still shows when audio is unavailable. */ }
  }
  document.addEventListener('click', prepare, true);
  document.addEventListener('keydown', prepare, true);
  return () => {
    if (audio?.state !== 'running') return;
    try {
      const start = audio.currentTime;
      const note = audio.createOscillator();
      const volume = audio.createGain();
      note.frequency.setValueAtTime(660, start);
      note.frequency.setValueAtTime(880, start + 0.085);
      volume.gain.setValueAtTime(0, start);
      volume.gain.linearRampToValueAtTime(0.08, start + 0.02);
      volume.gain.exponentialRampToValueAtTime(0.001, start + 0.22);
      note.connect(volume).connect(audio.destination);
      note.onended = () => { note.disconnect(); volume.disconnect(); };
      note.start(start);
      note.stop(start + 0.23);
    } catch { /* The toast is independent of audio playback. */ }
  };
}

/** @param {HTMLElement} mountPoint */
export function createToaster(mountPoint) {
  const playRequestChime = createRequestChime();
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.tone = 'info';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.hidden = true;

  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  const text = document.createElement('span');
  text.className = 'toast-text';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'toast-action';
  action.hidden = true;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.setAttribute('aria-label', 'Tutup notifikasi');
  close.append(createIcon('x', { size: 14 }));
  el.append(icon, text, action, close);
  mountPoint.appendChild(el);

  let timer = null;
  let handler = null;
  let remaining = 0;
  let startedAt = 0;
  let paused = false;

  function schedule(ms) {
    clearTimeout(timer);
    remaining = ms;
    startedAt = Date.now();
    timer = setTimeout(hide, ms);
  }

  function hide() {
    clearTimeout(timer);
    timer = null;
    el.hidden = true;
    handler = null;
    paused = false;
  }

  function pause() {
    if (el.hidden || paused) return;
    paused = true;
    clearTimeout(timer);
    remaining = Math.max(0, remaining - (Date.now() - startedAt));
  }

  function resume() {
    if (el.hidden || !paused) return;
    paused = false;
    schedule(Math.max(remaining, 1500));
  }

  el.addEventListener('pointerenter', pause);
  el.addEventListener('pointerleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', resume);
  action.addEventListener('click', () => {
    const run = handler;
    hide();
    run?.();
  });
  close.addEventListener('click', hide);

  return {
    /**
     * @param {string} message
     * @param {{ actionLabel?: string, onAction?: (() => void) | null, ms?: number, tone?: ToastTone, turnRequest?: boolean }} [options]
     */
    show(message, { actionLabel = '', onAction = null, ms = 8000, tone = 'info', turnRequest = false } = {}) {
      const kind = normalizeTone(tone);
      el.dataset.tone = kind;
      el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
      el.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
      icon.textContent = '';
      icon.append(createIcon(TONE_ICONS[kind], { size: 16 }));
      text.textContent = message;
      // Long messages are clamped to three lines; the full text stays available on hover.
      text.title = message;
      handler = onAction;
      action.hidden = !(actionLabel && onAction);
      action.textContent = actionLabel;
      paused = false;
      el.hidden = false;
      schedule(ms);
      if (turnRequest) playRequestChime();
    },
    hide,
  };
}
