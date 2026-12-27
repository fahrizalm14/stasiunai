// MCP tool list rendering, cached probe results and the read-only "Info MCP" dialog.
import { httpServer } from '../core/extensions.js';
import { probeMcp } from '../core/mcp-probe.js';
import { openMcpSession } from '../core/mcp/session.js';
import type { BundleRef } from '../core/mcp-store.js';
import { setButtonBusy } from './spinner.js';
import { createIcon } from './icons.js';
import type { IconName } from './primitives.js';
import type { McpTurnServer } from '../core/chat-extensions.js';
import { el, button } from './extension-library.js';
import type { Platform } from '../platform/contract.js';

export interface McpToolInfo {
  name: string;
  description?: string;
}

export interface ToolsView {
  state: 'idle' | 'loading' | 'ok' | 'error';
  tools?: McpToolInfo[];
  message?: string;
  at?: number;
}

export interface ToolsRepo {
  getSetting: (key: string, fallback?: unknown) => Promise<unknown>;
  setSetting: (key: string, value: unknown) => Promise<unknown>;
}

export interface McpToolsContext {
  platform: Platform;
  repo: ToolsRepo;
}

export interface McpInfoItem {
  name: string;
  scope: string;
  target: string;
  keyBase: string;
  authKey: string;
  trusted?: boolean;
  enabled?: boolean;
  bundle?: BundleRef;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeTools(value: unknown): McpToolInfo[] | null {
  if (!Array.isArray(value)) return null;
  const tools: McpToolInfo[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== 'string') return null;
    const description = typeof entry.description === 'string' ? entry.description : undefined;
    tools.push(description ? { name: entry.name, description } : { name: entry.name });
  }
  return tools;
}

function normalizeAuth(value: unknown): {
  bearer?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
} {
  if (!isRecord(value)) return {};
  const toStringMap = (raw: unknown): Record<string, string> | undefined => {
    if (!isRecord(raw)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  };
  return {
    bearer: typeof value.bearer === 'string' ? value.bearer : undefined,
    headers: toStringMap(value.headers),
    query: toStringMap(value.query),
  };
}

/** Settings key that stores the last successful tools/list result for one server. */
export function toolsKey(keyBase: string, name: string, target: string): string {
  return 'ext.tools.' + JSON.stringify([keyBase, 'MCP', name, target]);
}

const STATE_ICONS: Record<ToolsView['state'], IconName> = {
  loading: 'refresh',
  ok: 'check-circle',
  error: 'alert-circle',
  idle: 'info',
};

/**
 * Render a probe state into a container. Text only, never markup.
 */
export function renderTools(box: HTMLElement, view: ToolsView): void {
  box.className = 'ext-tools';
  box.dataset.state = view.state;
  box.setAttribute('aria-busy', String(view.state === 'loading'));
  box.replaceChildren();
  const head = el('div', '', 'ext-tools-head');
  head.append(createIcon(STATE_ICONS[view.state], { size: 14 }));
  if (view.state === 'loading') head.append(el('span', 'Menghubungkan dan membaca daftar alat…'));
  else if (view.state === 'error') head.append(el('span', view.message || 'Koneksi gagal. Periksa URL dan autentikasi.'));
  else if (view.state === 'idle') head.append(el('span', view.message || 'Daftar alat belum dimuat.'));
  else {
    const count = view.tools?.length ?? 0;
    head.append(el('span', count ? count + ' alat tersedia' : 'Terhubung, server tidak menyediakan alat.'));
    if (view.at) head.append(el('span', 'Diperbarui ' + new Date(view.at).toLocaleString('id-ID',
      { dateStyle: 'medium', timeStyle: 'short' }), 'ext-tools-time'));
  }
  box.append(head);
  if (view.state !== 'ok' || !view.tools?.length) return;
  const list = el('ul', '', 'ext-tools-list');
  for (const tool of view.tools) {
    const row = el('li', '', 'ext-tool');
    row.append(el('code', tool.name, 'ext-tool-name'));
    if (tool.description) {
      const desc = el('span', tool.description, 'ext-tool-desc');
      desc.title = tool.description;
      row.append(desc);
    }
    list.append(row);
  }
  box.append(list);
}

/**
 * Probe a server, render the result and cache it on success.
 */
export async function loadTools(
  data: McpToolsContext,
  cfg: McpTurnServer,
  cwd: string,
  box: HTMLElement,
  cacheKey: string,
): Promise<boolean> {
  renderTools(box, { state: 'loading' });
  try {
    const raw = cfg.env === undefined ? await probeMcp(data.platform, cfg, cwd, { details: true })
      : await listPackageTools(data.platform, cfg, cwd);
    const tools = normalizeTools(raw) ?? [];
    const at = Date.now();
    renderTools(box, { state: 'ok', tools, at });
    await data.repo.setSetting(cacheKey, { at, tools });
    return true;
  } catch (error) {
    const timeout = error instanceof Error && /Waktu|batas/.test(error.message);
    renderTools(box, { state: 'error', message: timeout ? error.message : undefined });
    return false;
  }
}

async function listPackageTools(platform: Platform, cfg: McpTurnServer, cwd: string) {
  const session = await openMcpSession({
    platform, cwd, timeoutMs: 30_000,
    server: { command: cfg.target, args: cfg.args.map(String), env: cfg.env },
  });
  try { return await session.listTools(); } finally { session.close(); }
}

/** Show the cached list for a saved server, or an idle hint. */
export async function showCachedTools(
  repo: ToolsRepo,
  cacheKey: string,
  box: HTMLElement,
  hint: string,
): Promise<void> {
  const cached = await repo.getSetting(cacheKey, null);
  const tools = isRecord(cached) ? normalizeTools(cached.tools) : null;
  if (isRecord(cached) && tools) {
    const at = typeof cached.at === 'number' ? cached.at : undefined;
    renderTools(box, { state: 'ok', tools, at });
  } else {
    renderTools(box, { state: 'idle', message: hint });
  }
}

/**
 * Open a read-only dialog with server details and its tools. Secrets are never shown.
 */
export async function openMcpInfo(
  mount: HTMLElement,
  data: McpToolsContext,
  item: McpInfoItem,
  { cwd, onEdit, resolveServer }: { cwd: string; onEdit?: () => void; resolveServer?: () => Promise<McpTurnServer> },
): Promise<HTMLDialogElement> {
  const auth = normalizeAuth(await data.repo.getSetting(item.authKey, {}));
  const cacheKey = toolsKey(item.keyBase, item.name, item.target);
  const dialog = el('dialog', '', 'stasiun-dialog ext-editor ext-info');
  dialog.setAttribute('aria-label', 'Info MCP ' + item.name);
  const head = el('header', '', 'ext-editor-head');
  const copy = el('div', '', 'ext-editor-copy');
  copy.append(el('h2', item.name, 'ext-editor-title'), el('p', 'Konektor MCP · ' + item.scope, 'ext-editor-desc'));
  const dismiss = button('', () => dialog.close(), 'dialog-close');
  dismiss.setAttribute('aria-label', 'Tutup');
  dismiss.append(createIcon('x', { size: 16 }));
  head.append(copy, dismiss);

  const facts = el('dl', '', 'ext-facts');
  const fact = (label: string, value: string, cls = ''): void => {
    facts.append(el('dt', label), el('dd', value, cls));
  };
  if (item.bundle) {
    fact('Versi paket', item.bundle.version);
    fact('Sumber lokal', item.bundle.source);
  } else fact('URL', item.target, 'is-mono');
  fact('Status', !item.trusted ? 'Belum diizinkan' : item.enabled ? 'Aktif' : 'Nonaktif');
  const secrets = [auth.bearer && 'Bearer token', Object.keys(auth.headers ?? {}).length && 'Header',
    Object.keys(auth.query ?? {}).length && 'Parameter URL'].filter(Boolean);
  if (!item.bundle) fact('Autentikasi', secrets.length ? secrets.join(', ') + ' tersimpan' : 'Tidak ada');

  const section = el('section', '', 'ext-info-tools');
  const sectionHead = el('div', '', 'ext-section-head');
  sectionHead.append(el('h3', 'Daftar alat', 'ext-info-heading'));
  const box = el('div');
  box.setAttribute('role', 'status');
  const refresh = button('', async () => {
    setButtonBusy(refresh, true);
    try {
      const cfg = resolveServer ? await resolveServer() : httpServer(item.name, item.target, auth);
      await loadTools(data, cfg, cwd, box, cacheKey);
    }
    catch (error) { renderTools(box, { state: 'error', message: error instanceof Error ? error.message : undefined }); }
    finally { setButtonBusy(refresh, false); }
  }, 'ext-show-all');
  refresh.append(createIcon('refresh', { size: 14 }), el('span', 'Muat ulang'));
  refresh.disabled = Boolean(item.bundle && (!item.trusted || !item.enabled));
  if (refresh.disabled) refresh.title = 'Aktifkan paket di Plugin untuk menguji koneksi.';
  sectionHead.append(refresh);
  section.append(sectionHead, box);
  const body = el('div', '', 'dialog-form ext-form');
  body.append(facts, section);

  const actions = el('div', '', 'dialog-footer ext-actions');
  if (onEdit && item.scope !== 'Bawaan') actions.append(button('Edit', () => { dialog.close(); onEdit(); }));
  actions.append(button('Tutup', () => dialog.close(), 'btn-primary'));
  dialog.append(head, body, actions);
  dialog.onclose = () => dialog.remove();
  mount.append(dialog);
  await showCachedTools(data.repo, cacheKey, box, 'Pilih Muat ulang untuk membaca alat dari server.');
  dialog.showModal();
  return dialog;
}
