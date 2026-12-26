// Small DOM helpers shared by document editors (all text goes through textContent).

import { createIcon } from '../icons.js';

export type DocumentToast = (message: string, options?: { tone?: 'info'|'success'|'warning'|'error' }) => void;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Toolbar button with an accessible name; icon-only when `icon` is set and `showLabel` false. */
export function toolButton({ label, icon, showLabel = !icon, onClick, pressed, className = '' }: { label: string, icon?: string, showLabel?: boolean, onClick: () => void, pressed?: boolean, className?: string }): HTMLButtonElement {
  const btn = (el('button', `doc-tool-btn ${className}`.trim()) as HTMLButtonElement);
  btn.type = 'button';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  if (pressed !== undefined) btn.setAttribute('aria-pressed', String(pressed));
  if (icon) btn.appendChild(createIcon(icon, { size: 14 }));
  if (showLabel) btn.appendChild(el('span', 'doc-tool-label', label));
  btn.addEventListener('click', () => onClick());
  return btn;
}

/** Role=toolbar group with roving arrow-key focus between its buttons. */
export function toolbar(label: string, ...children: HTMLElement[]) {
  const bar = el('div', 'doc-toolbar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', label);
  bar.append(...children);
  bar.addEventListener('keydown', event => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    if ((event.target as HTMLElement).matches('input, select, textarea')) return;
    const items = [...bar.querySelectorAll('button:not([disabled]), select, input')];
    const idx = items.indexOf((event.target as Element));
    if (idx === -1) return;
    event.preventDefault();
    const next = items[(idx + (event.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length];
    (next as HTMLElement).focus();
  });
  return bar;
}

/** Thin separator inside a toolbar. */
export function separator() {
  const sep = el('span', 'doc-tool-sep');
  sep.setAttribute('aria-hidden', 'true');
  return sep;
}

/** Notice line (warning/info) shown above a document. */
export function notice(text: string, tone: 'info'|'warning'|'error' = 'info') {
  const box = el('div', `doc-notice is-${tone}`, text);
  box.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  return box;
}

/** Walk upward from `node` to find the first element matching `predicate` (works in real and synthetic DOMs). */
export function findAncestor(node: unknown, predicate: (el: HTMLElement) => boolean, stopAt: HTMLElement|null = null): HTMLElement|null {
  let cur = node;
  while (cur && typeof cur === 'object' && cur !== stopAt) {
    const element = cur as HTMLElement;
    if (predicate(element)) return element;
    cur = element.parentNode ?? ('parent' in cur ? cur.parent : null);
  }
  return null;
}

/** Return true when a keyboard event targets an editable field (native undo applies there). */
export function isTypingTarget(target: unknown) {
  if (!target || typeof target !== 'object') return false;
  const node = target as Partial<HTMLElement> & { tag?: string };
  if (node.isContentEditable) return true;
  if (typeof node.matches === 'function') return Boolean(node.matches('input, textarea, select'));
  const tag = String(node.tagName || node.tag || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
