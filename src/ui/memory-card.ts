// One memory = one card: a sentence, small provenance text, and actions shown on hover/focus.
// Memory text always goes through textContent.

import { createIcon } from './icons.js';
import { formatRelativeTime } from './time.js';

/**
 * @typedef {{
 *   key: string, scope: 'session'|'project'|'global', id?: string, name?: string, text: string,
 *   preview?: string, origin?: 'auto'|'manual', source?: string, createdAt?: number, pending?: boolean,
 *   suggestedScope?: 'project'|'global'|null,
 * }} MemoryItem
 */

const SCOPE_LABEL = { project: 'proyek', global: 'global' };
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();

/** @param {string} text @param {string} label @param {() => void} onClick @param {string} [extra] */
export function smallButton(text, label, onClick, extra = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `panel-btn-ghost memory-action${extra ? ` ${extra}` : ''}`;
  button.textContent = text;
  button.setAttribute('aria-label', label);
  button.addEventListener('click', onClick);
  return button;
}

/**
 * Compact icon button that keeps an exact sr-only text label for screen readers and tests.
 * @param {'pencil'|'trash'|'folder'|'globe'} icon
 * @param {string} text
 * @param {string} label
 * @param {() => void} onClick
 * @param {string} [extra]
 */
function iconAction(icon, text, label, onClick, extra = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `memory-icon-btn${extra ? ` ${extra}` : ''}`;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.appendChild(createIcon(icon, { size: 13, strokeWidth: 1.75 }));
  const sr = document.createElement('span');
  sr.className = 'sr-only';
  sr.textContent = text;
  button.appendChild(sr);
  button.addEventListener('click', onClick);
  return button;
}

/** @param {MemoryItem} item */
export function metaText(item, now = Date.now()) {
  const parts = [];
  if (item.origin === 'auto') parts.push('Otomatis');
  else if (item.origin === 'manual') parts.push('Dari kamu');
  if (item.source) parts.push(item.source);
  if (item.createdAt) parts.push(formatRelativeTime(item.createdAt, now));
  if (item.pending && item.suggestedScope) parts.push(`Saran: jadikan ${SCOPE_LABEL[item.suggestedScope]}`);
  return parts.join(' · ');
}

/**
 * @param {MemoryItem} item
 * @param {{
 *   canPromoteProject: boolean,
 *   onApprove?: (item: MemoryItem) => void, onDismiss?: (item: MemoryItem) => void,
 *   onSave: (item: MemoryItem, text: string) => Promise<boolean>, onRemove: (item: MemoryItem) => void,
 *   onPromote: (item: MemoryItem, target: 'project'|'global') => void,
 * }} actions
 */
export function createMemoryCard(item, actions) {
  const li = document.createElement('li');
  li.className = 'memory-card';
  li.dataset.key = item.key;
  li.tabIndex = 0;
  li.setAttribute('aria-label', `Memori: ${item.text}`);

  let expanded = false;
  const text = document.createElement('p');
  text.className = 'memory-card-text';
  const hasMore = Boolean(item.preview && item.preview !== item.text);
  const collapsedText = hasMore
    ? (oneLine(item.text).startsWith(oneLine(item.preview)) && item.text.length > item.preview.length && !item.preview.endsWith('…')
      ? `${item.preview}…` : item.preview)
    : item.text;
  const syncText = () => {
    text.textContent = expanded || !hasMore ? item.text : collapsedText;
    text.classList.toggle('is-expanded', expanded || !hasMore);
  };
  syncText();

  let toggleBtn = null;
  if (hasMore) {
    toggleBtn = smallButton('Selengkapnya', 'Tampilkan isi lengkap memori', () => {
      expanded = !expanded;
      syncText();
      toggleBtn.textContent = expanded ? 'Ringkas' : 'Selengkapnya';
      toggleBtn.setAttribute('aria-label', expanded ? 'Ringkas isi memori' : 'Tampilkan isi lengkap memori');
      toggleBtn.setAttribute('aria-expanded', String(expanded));
    }, 'memory-card-toggle');
    toggleBtn.setAttribute('aria-expanded', 'false');
  }

  const meta = document.createElement('p');
  meta.className = 'memory-card-meta';
  meta.textContent = metaText(item);
  meta.hidden = !meta.textContent;

  const bar = document.createElement('div');
  bar.className = 'memory-card-actions';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Aksi memori');
  const short = item.text.length > 40 ? `${item.text.slice(0, 40)}…` : item.text;

  /** @type {Node[]} */
  let viewNodes;
  if (item.pending) {
    li.classList.add('is-pending');
    bar.classList.add('is-visible');
    bar.append(
      smallButton('Setujui', `Setujui memori ${short}`, () => actions.onApprove?.(item), 'is-primary'),
      smallButton('Abaikan', `Abaikan memori ${short}`, () => actions.onDismiss?.(item)),
    );
    viewNodes = toggleBtn ? [meta, text, toggleBtn, bar] : [meta, text, bar];
  } else {
    const head = document.createElement('div');
    head.className = 'memory-card-head';
    bar.append(
      iconAction('pencil', 'Edit', `Edit memori ${short}`, () => startEdit()),
    );
    if (item.scope === 'session' && actions.canPromoteProject) {
      bar.append(iconAction('folder', 'Jadikan proyek', `Jadikan memori proyek: ${short}`, () => actions.onPromote(item, 'project')));
    }
    if (item.scope !== 'global') {
      bar.append(iconAction('globe', 'Jadikan global', `Jadikan memori global: ${short}`, () => actions.onPromote(item, 'global')));
    }
    bar.append(
      iconAction('trash', 'Hapus', `Hapus memori ${short}`, () => actions.onRemove(item), 'is-danger'),
    );
    head.append(meta, bar);
    viewNodes = toggleBtn ? [head, text, toggleBtn] : [head, text];
  }
  li.append(...viewNodes);

  function startEdit() {
    const input = document.createElement('textarea');
    input.className = 'memory-edit-input';
    input.rows = item.text.length > 140 || item.text.includes('\n') ? 4 : 2;
    input.value = item.text;
    input.setAttribute('aria-label', 'Isi memori');
    const finish = () => { li.replaceChildren(...viewNodes); li.focus(); };
    const save = async () => {
      const value = input.value.trim();
      if (!value || value === item.text.trim()) { finish(); return; }
      if (await actions.onSave(item, value)) finish();
    };
    const controls = document.createElement('div');
    controls.className = 'memory-card-actions is-visible';
    controls.append(
      smallButton('Simpan', 'Simpan memori', () => void save(), 'is-primary'),
      smallButton('Batal', 'Batal mengedit', finish),
    );
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(); }
      else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void save(); }
    });
    li.replaceChildren(input, controls);
    input.focus();
  }

  return li;
}
