// Small DOM helpers shared by document editors (all text goes through textContent).

import { createIcon } from '../icons.js';

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
export function el(tag, className = '', text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Toolbar button with an accessible name; icon-only when `icon` is set and `showLabel` false.
 * @param {{ label: string, icon?: string, showLabel?: boolean, onClick: () => void, pressed?: boolean, className?: string }} opts
 * @returns {HTMLButtonElement}
 */
export function toolButton({ label, icon, showLabel = !icon, onClick, pressed, className = '' }) {
  const btn = /** @type {HTMLButtonElement} */ (el('button', `doc-tool-btn ${className}`.trim()));
  btn.type = 'button';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  if (pressed !== undefined) btn.setAttribute('aria-pressed', String(pressed));
  if (icon) btn.appendChild(createIcon(icon, { size: 14 }));
  if (showLabel) btn.appendChild(el('span', 'doc-tool-label', label));
  btn.addEventListener('click', () => onClick());
  return btn;
}

/**
 * Role=toolbar group with roving arrow-key focus between its buttons.
 * @param {string} label
 * @param {...HTMLElement} children
 */
export function toolbar(label, ...children) {
  const bar = el('div', 'doc-toolbar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', label);
  bar.append(...children);
  bar.addEventListener('keydown', event => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    if (/** @type {HTMLElement} */ (event.target).matches('input, select, textarea')) return;
    const items = [...bar.querySelectorAll('button:not([disabled]), select, input')];
    const idx = items.indexOf(/** @type {Element} */ (event.target));
    if (idx === -1) return;
    event.preventDefault();
    const next = items[(idx + (event.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length];
    /** @type {HTMLElement} */ (next).focus();
  });
  return bar;
}

/** Thin separator inside a toolbar. */
export function separator() {
  const sep = el('span', 'doc-tool-sep');
  sep.setAttribute('aria-hidden', 'true');
  return sep;
}

/**
 * Notice line (warning/info) shown above a document.
 * @param {string} text
 * @param {'info'|'warning'|'error'} [tone]
 */
export function notice(text, tone = 'info') {
  const box = el('div', `doc-notice is-${tone}`, text);
  box.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  return box;
}

/**
 * Walk upward from `node` to find the first element matching `predicate` (works in real and synthetic DOMs).
 * @param {any} node
 * @param {(el: any) => boolean} predicate
 * @param {any} [stopAt]
 * @returns {any}
 */
export function findAncestor(node, predicate, stopAt = null) {
  let cur = node;
  while (cur && cur !== stopAt) {
    if (predicate(cur)) return cur;
    cur = cur.parentNode ?? cur.parent ?? null;
  }
  return null;
}

/** Return true when a keyboard event targets an editable field (native undo applies there). */
export function isTypingTarget(target) {
  const node = /** @type {any} */ (target);
  if (!node) return false;
  if (node.isContentEditable) return true;
  if (typeof node.matches === 'function') return Boolean(node.matches('input, textarea, select'));
  const tag = String(node.tagName || node.tag || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
