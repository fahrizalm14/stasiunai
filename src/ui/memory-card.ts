// One memory = one card: a sentence, small provenance text, and actions shown on hover/focus.
// Memory text always goes through textContent.

import { createIcon } from './icons.js';
import { formatRelativeTime } from './time.js';

export interface MemoryItem {
  key: string;
  scope: 'session' | 'project' | 'global';
  id?: string;
  name?: string;
  text: string;
  preview?: string;
  origin?: 'auto' | 'manual';
  source?: string;
  createdAt?: number;
  pending?: boolean;
  suggestedScope?: 'project' | 'global' | null;
  conversationId?: string;
  projectId?: string | null;
}

export interface MemoryCardActions {
  canPromoteProject: boolean;
  onApprove?: (item: MemoryItem) => void;
  onDismiss?: (item: MemoryItem) => void;
  onSave: (item: MemoryItem, text: string) => Promise<boolean>;
  onRemove: (item: MemoryItem) => void;
  onPromote: (item: MemoryItem, target: 'project' | 'global') => void;
}

const SCOPE_LABEL: Record<'project' | 'global', string> = { project: 'proyek', global: 'global' };
const oneLine = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

export function smallButton(text: string, label: string, onClick: () => void, extra = ''): HTMLButtonElement {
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
 */
function iconAction(
  icon: 'pencil' | 'trash' | 'folder' | 'globe',
  text: string,
  label: string,
  onClick: () => void,
  extra = '',
): HTMLButtonElement {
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

export function metaText(item: MemoryItem, now = Date.now()): string {
  const parts: string[] = [];
  if (item.origin === 'auto') parts.push('Otomatis');
  else if (item.origin === 'manual') parts.push('Dari kamu');
  if (item.source) parts.push(item.source);
  if (item.createdAt) parts.push(formatRelativeTime(item.createdAt, now));
  if (item.pending && item.suggestedScope) parts.push(`Saran: jadikan ${SCOPE_LABEL[item.suggestedScope]}`);
  return parts.join(' · ');
}

export function createMemoryCard(item: MemoryItem, actions: MemoryCardActions): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'memory-card';
  li.dataset.key = item.key;
  li.tabIndex = 0;
  li.setAttribute('aria-label', `Memori: ${item.text}`);

  let expanded = false;
  const text = document.createElement('p');
  text.className = 'memory-card-text';
  const preview = item.preview && item.preview !== item.text ? item.preview : null;
  const hasMore = preview !== null;
  const collapsedText = preview !== null
    ? (oneLine(item.text).startsWith(oneLine(preview)) && item.text.length > preview.length && !preview.endsWith('…')
      ? `${preview}…` : preview)
    : item.text;
  const syncText = (): void => {
    text.textContent = expanded || !hasMore ? item.text : collapsedText;
    text.classList.toggle('is-expanded', expanded || !hasMore);
  };
  syncText();

  let toggleBtn: HTMLButtonElement | null = null;
  if (hasMore) {
    const btn = smallButton('Selengkapnya', 'Tampilkan isi lengkap memori', () => {
      expanded = !expanded;
      syncText();
      btn.textContent = expanded ? 'Ringkas' : 'Selengkapnya';
      btn.setAttribute('aria-label', expanded ? 'Ringkas isi memori' : 'Tampilkan isi lengkap memori');
      btn.setAttribute('aria-expanded', String(expanded));
    }, 'memory-card-toggle');
    btn.setAttribute('aria-expanded', 'false');
    toggleBtn = btn;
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

  let viewNodes: Node[];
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
