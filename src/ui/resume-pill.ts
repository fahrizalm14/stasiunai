// "Resume" pill on the chat start screen: lists CLI sessions of the selected agent and imports one.
// Session titles, folders and messages are data; they are only ever shown through textContent.

import { createResumeIcon } from './icons.js';
import { positionFloatingPanel } from './popover.js';
import { formatCwdLabel, formatRelativeTime } from './time.js';
import { getAgentLabel } from './agents.js';
import type { Conversation } from './state.js';
import type { CliSessionItem } from '../core/cli-sessions/scan.js';
import type { ToastTone } from './toast.js';

export type { CliSessionItem };

export interface ResumePillDeps {
  listSessions: (agent: string, cwd: string) => Promise<CliSessionItem[]>;
  importSession: (conv: Conversation, item: CliSessionItem) => Promise<boolean>;
  toast?: (message: string, options?: { tone?: ToastTone }) => void;
}

export interface ResumePill {
  el: HTMLButtonElement;
  render(next: Conversation): void;
  closePanel(): void;
}

/** Agents whose session files this app can read. Others keep the pill disabled with a reason. */
export const RESUMABLE_AGENTS = new Set(['claude', 'codex', 'agy']);

type ResumeView = {
  status: 'loading' | 'ready' | 'empty' | 'error';
  items: CliSessionItem[];
  query: string;
};

export function createResumePill({ listSessions, importSession, toast = () => {} }: ResumePillDeps): ResumePill {
  const pill = document.createElement('button');
  pill.type = 'button';
  pill.className = 'composer-pill pill-resume';
  pill.setAttribute('aria-haspopup', 'dialog');
  pill.setAttribute('aria-label', 'Lanjutkan sesi CLI');
  const label = document.createElement('span');
  label.className = 'pill-label';
  label.textContent = 'Resume';
  pill.append(createResumeIcon(14), label);
  pill.hidden = true;

  let conv: Conversation | null = null;
  let panel: HTMLElement | null = null;
  let panelAgent = '';
  let requestId = 0;
  const view: ResumeView = { status: 'loading', items: [], query: '' };

  function closePanel(): void {
    if (!panel) return;
    panel.remove();
    panel = null;
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    pill.setAttribute('aria-expanded', 'false');
    pill.focus?.();
  }

  function onOutside(event: PointerEvent): void {
    const target = event.target as Node;
    if (panel && !panel.contains(target) && !pill.contains(target)) closePanel();
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') { event.preventDefault(); closePanel(); }
  }

  async function load(agent: string): Promise<void> {
    const id = ++requestId;
    view.status = 'loading';
    view.items = [];
    paint();
    try {
      const items = await listSessions(agent, conv?.cwd || '~');
      if (id !== requestId) return;
      view.items = items;
      view.status = items.length ? 'ready' : 'empty';
    } catch {
      if (id !== requestId) return;
      view.status = 'error';
    }
    paint();
  }

  function openPanel(): void {
    if (!conv || pill.disabled) return;
    panelAgent = conv.activeAgent;
    view.query = '';
    panel = document.createElement('div');
    panel.className = 'resume-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', `Sesi ${getAgentLabel(panelAgent)}`);
    document.body.appendChild(panel);
    pill.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    positionFloatingPanel(panel, { anchor: pill, align: 'left', preferAbove: true, minWidth: 340, estimatedHeight: 380 });
    void load(panelAgent);
  }

  /** Repaint the panel body. The header and search box are rebuilt only when the panel opens. */
  function paint(): void {
    if (!panel) return;
    const agentName = getAgentLabel(panelAgent);
    panel.setAttribute('aria-label', `Sesi ${agentName}`);
    if (!panel.querySelector('.resume-panel-search')) {
      const title = document.createElement('div');
      title.className = 'resume-panel-title';
      const search = document.createElement('input');
      search.type = 'search';
      search.className = 'resume-panel-search';
      search.placeholder = 'Cari sesi…';
      search.setAttribute('aria-label', 'Cari sesi');
      search.addEventListener('input', () => { view.query = search.value.trim().toLowerCase(); paintList(); });
      const list = document.createElement('div');
      list.className = 'resume-panel-list';
      list.setAttribute('role', 'list');
      panel.replaceChildren(title, search, list);
    }
    const titleEl = panel.querySelector<HTMLElement>('.resume-panel-title');
    if (titleEl) titleEl.textContent = `Lanjutkan sesi ${agentName}`;
    paintList();
  }

  function paintList(): void {
    const list = panel?.querySelector<HTMLElement>('.resume-panel-list');
    if (!list) return;
    list.replaceChildren();
    const status = (text: string, extra?: string): HTMLDivElement => {
      const node = document.createElement('div');
      node.className = `resume-panel-status${extra ? ` ${extra}` : ''}`;
      node.textContent = text;
      return node;
    };
    if (view.status === 'loading') {
      list.append(status('Memuat sesi…'));
      return;
    }
    if (view.status === 'error') {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn-retry';
      retry.textContent = 'Coba lagi';
      retry.addEventListener('click', () => void load(panelAgent));
      const node = status('Gagal membaca sesi dari CLI. Periksa instalasi agen lalu coba lagi.', 'is-error');
      list.append(node, retry);
      return;
    }
    if (view.status === 'empty') {
      list.append(status(`Belum ada sesi ${getAgentLabel(panelAgent)} yang bisa dilanjutkan.`));
      return;
    }
    const matches = view.items.filter(item => !view.query
      || `${item.title} ${item.cwd}`.toLowerCase().includes(view.query));
    if (!matches.length) {
      list.append(status('Tidak ada sesi yang cocok.'));
      return;
    }
    for (const item of matches) list.append(itemNode(item));
  }

  function itemNode(item: CliSessionItem): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'resume-item';
    button.setAttribute('role', 'listitem');
    const title = document.createElement('span');
    title.className = 'resume-item-title';
    title.textContent = item.title || 'Sesi tanpa judul';
    const meta = document.createElement('span');
    meta.className = 'resume-item-meta';
    const parts = [formatRelativeTime(item.updatedAt), formatCwdLabel(item.cwd)];
    if (item.messageCount) parts.push(`± ${item.messageCount} pesan`);
    meta.textContent = parts.filter(Boolean).join(' · ');
    meta.title = item.cwd;
    button.append(title, meta);
    button.addEventListener('click', () => void pick(item));
    return button;
  }

  async function pick(item: CliSessionItem): Promise<void> {
    const target = conv;
    if (!target) return;
    closePanel();
    try {
      const ok = await importSession(target, item);
      if (!ok) toast('Sesi belum bisa dibuka di chat ini. Coba lagi dari chat kosong.');
    } catch {
      toast('Gagal membuka sesi. Coba lagi.', { tone: 'error' });
    }
  }

  pill.addEventListener('click', () => {
    if (panel) closePanel();
    else openPanel();
  });

  return {
    el: pill,
    render(next: Conversation): void {
      conv = next;
      const agent = next.activeAgent;
      const visible = next.loaded && !next.running && !next.archived && !next.deleting && next.messages.length === 0;
      pill.hidden = !visible;
      const supported = RESUMABLE_AGENTS.has(agent);
      pill.disabled = !supported;
      pill.title = supported ? '' : `Format sesi ${getAgentLabel(agent)} belum didukung`;
      // Switching agents while the panel is open reloads its list for the new agent.
      if (panel && agent !== panelAgent) {
        panelAgent = agent;
        void load(agent);
      }
    },
    closePanel,
  };
}
