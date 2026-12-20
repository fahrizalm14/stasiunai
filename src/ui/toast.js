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

/** @param {HTMLElement} mountPoint */
export function createToaster(mountPoint) {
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
     * @param {{ actionLabel?: string, onAction?: (() => void) | null, ms?: number, tone?: ToastTone }} [options]
     */
    show(message, { actionLabel = '', onAction = null, ms = 8000, tone = 'info' } = {}) {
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
    },
    hide,
  };
}
