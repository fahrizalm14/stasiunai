// MCP tool list rendering, cached probe results and the read-only "Info MCP" dialog.
import { httpServer } from '../core/extensions.js';
import { probeMcp } from '../core/mcp-probe.js';
import { setButtonBusy } from './spinner.js';
import { createIcon } from './icons.js';
import { el, button } from './extension-library.js';

/** Settings key that stores the last successful tools/list result for one server. */
export function toolsKey(keyBase, name, target) {
  return 'ext.tools.' + JSON.stringify([keyBase, 'MCP', name, target]);
}

/**
 * Render a probe state into a container. Text only, never markup.
 * @param {HTMLElement} box
 * @param {{ state: 'idle' | 'loading' | 'ok' | 'error', tools?: {name: string, description?: string}[], message?: string, at?: number }} view
 */
export function renderTools(box, view) {
  box.className = 'ext-tools';
  box.dataset.state = view.state;
  box.setAttribute('aria-busy', String(view.state === 'loading'));
  box.replaceChildren();
  const head = el('div', '', 'ext-tools-head');
  const icon = { loading: 'refresh', ok: 'check-circle', error: 'alert-circle', idle: 'info' }[view.state];
  head.append(createIcon(icon, { size: 14 }));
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
 * @param {any} data catalog data with platform and repo
 * @param {any} cfg validated server config
 * @param {string} cwd
 * @param {HTMLElement} box
 * @param {string} cacheKey
 */
export async function loadTools(data, cfg, cwd, box, cacheKey) {
  renderTools(box, { state: 'loading' });
  try {
    const tools = await probeMcp(data.platform, cfg, cwd, { details: true });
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

/** Show the cached list for a saved server, or an idle hint. */
export async function showCachedTools(repo, cacheKey, box, hint) {
  const cached = await repo.getSetting(cacheKey, null);
  if (cached && Array.isArray(cached.tools)) renderTools(box, { state: 'ok', tools: cached.tools, at: cached.at });
  else renderTools(box, { state: 'idle', message: hint });
}

/**
 * Open a read-only dialog with server details and its tools. Secrets are never shown.
 * @param {HTMLElement} mount
 * @param {any} data catalog data
 * @param {any} item MCP catalog item
 * @param {{ cwd: string, onEdit?: () => void }} opts
 */
export async function openMcpInfo(mount, data, item, { cwd, onEdit }) {
  const auth = await data.repo.getSetting(item.authKey, {}) ?? {};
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
  const fact = (label, value, cls = '') => {
    facts.append(el('dt', label), el('dd', value, cls));
  };
  fact('URL', item.target, 'is-mono');
  fact('Status', !item.trusted ? 'Belum diizinkan' : item.enabled ? 'Aktif' : 'Nonaktif');
  const secrets = [auth.bearer && 'Bearer token', Object.keys(auth.headers ?? {}).length && 'Header',
    Object.keys(auth.query ?? {}).length && 'Parameter URL'].filter(Boolean);
  fact('Autentikasi', secrets.length ? secrets.join(', ') + ' tersimpan' : 'Tidak ada');

  const section = el('section', '', 'ext-info-tools');
  const sectionHead = el('div', '', 'ext-section-head');
  sectionHead.append(el('h3', 'Daftar alat', 'ext-info-heading'));
  const box = el('div');
  box.setAttribute('role', 'status');
  const refresh = button('', async () => {
    setButtonBusy(refresh, true);
    try { await loadTools(data, httpServer(item.name, item.target, auth), cwd, box, cacheKey); }
    catch (error) { renderTools(box, { state: 'error', message: error instanceof Error ? error.message : undefined }); }
    finally { setButtonBusy(refresh, false); }
  }, 'ext-show-all');
  refresh.append(createIcon('refresh', { size: 14 }), el('span', 'Muat ulang'));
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
