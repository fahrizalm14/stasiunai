// Run button, server chips and the topbar indicator for the dev servers of the active chat's folder.

import { normalizePath } from '../core/artifact-paths.js';
import { createServerConfig } from '../core/dev-server/config.js';
import { detectServers, type ServerCommand } from '../core/dev-server/detect.js';
import { serverFixPrompt, type PageErrors } from '../core/dev-server/fix-prompt.js';
import { createDevServers, type DevServerOptions, type ServerView } from '../core/dev-server/manager.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
import type { Platform } from '../platform/contract.js';
import { createServerConflictDialog, createServerEditDialog } from './dev-server-dialogs.js';
import { createExpoDialog } from './dev-server-expo.js';
import { createServerLogDialog } from './dev-server-log.js';
import { panelLabel } from './panel-language.js';
import type { PopoverMenuItem } from './popover.js';
import { createUiButton } from './primitives.js';
import type { ToastOptions } from './toast.js';

export interface DevServerControlsOptions {
  host: HTMLElement;
  getPlatform: () => Platform | null;
  /** Working folder of the active chat, or '' when it cannot run servers. */
  getFolder: () => string;
  openMenu: (options: { anchor: HTMLElement; items: PopoverMenuItem[]; align: 'right' }) => void;
  toast: (message: string, options?: ToastOptions) => void;
  openExpo?: (port: number) => void;
  openBrowser: (url: string) => void;
  /** Put a prompt in the active chat's draft without sending it. False when there is no usable composer. */
  fillDraft: (text: string) => boolean;
  /** Console errors of the page in the active chat's Browser. */
  getPageErrors?: () => Promise<PageErrors | null>;
  timing?: Pick<DevServerOptions, 'graceMs' | 'openDelayMs'>;
}

const isAlive = ({ status }: ServerView) => status !== 'stopped' && status !== 'failed';
const folderName = (folder: string) => folder.split('/').filter(Boolean).at(-1) ?? folder;
const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

/** Folder whose servers a chat may run, or '' for remote chats, missing worktrees, and the home folder. */
export function serverFolder(
  conv: { cwd: string; remote?: boolean; worktreeMissing?: boolean } | null | undefined, home: string,
): string {
  if (!conv || !home || conv.remote || conv.worktreeMissing) return '';
  const folder = normalizePath(conv.cwd, home);
  return folder.startsWith('/') && folder !== '/' && folder !== normalizePath(home) ? folder : '';
}

export function createDevServerControls({
  host, getPlatform, getFolder, openMenu, toast, openBrowser, openExpo, fillDraft, getPageErrors, timing,
}: DevServerControlsOptions) {
  const config = createServerConfig(getPlatform);
  const servers = createDevServers({
    ...timing,
    getPlatform,
    // The Browser tab belongs to the active chat, so another folder's server never takes it over.
    onExpoReady: (folder, port) => { if (folder === getFolder()) openExpo?.(port); },
    onReady: (folder, url) => { if (folder === getFolder()) openBrowser(url); },
    onFailed: (folder, server) => toast(t('dev_server.failed', { name: serverName(folder, server) }), {
      tone: 'error',
      ...(folder === getFolder()
        ? { actionLabel: t('dev_server.ask_fix'), onAction: () => askFix(folder, [server]) }
        : { actionLabel: t('dev_server.log'), onAction: () => showLog(folder, server.id) }),
    }),
  });
  const editCommands = createServerEditDialog(host);
  const askConflict = createServerConflictDialog(host);
  const showLog = createServerLogDialog(host, servers, serverName, {
    available: folder => folder === getFolder(),
    ask: (folder, server) => askFix(folder, [server]),
  });
  let busy = false;

  function serverName(folder: string, server: ServerView) {
    const twins = servers.list(folder).filter(item => item.dir === server.dir);
    const name = server.dir || folderName(folder);
    return twins.length > 1 ? `${name}: ${server.command}` : name;
  }

  function askFix(folder: string, broken: ServerView[]) {
    if (!broken.length) return;
    // The active chat may have changed since the button appeared; its agent works in another folder.
    if (folder !== getFolder()) { showLog(folder, broken[0].id); return; }
    if (!getPageErrors) { fillFix(folder, broken, null); return; }
    void getPageErrors().catch(() => null).then(page => {
      // The user may have opened another chat while the page was read.
      if (folder === getFolder()) fillFix(folder, broken, page);
    });
  }

  function fillFix(folder: string, broken: ServerView[], page: PageErrors | null) {
    const filled = fillDraft(serverFixPrompt(broken.map(server => ({
      name: serverName(folder, server),
      folder: server.dir ? `${folder}/${server.dir}` : folder,
      command: server.command,
      log: servers.log(folder, server.id),
    })), page));
    if (!filled) toast(t('dev_server.ask_fix_failed'), { tone: 'error' });
  }

  const failedServers = (folder: string) => servers.list(folder).filter(server => server.status === 'failed');

  const bar = document.createElement('div');
  bar.className = 'dev-server-bar';
  bar.hidden = true;
  const runBtn = createUiButton({ label: ' ', variant: 'primary', size: 'sm', icon: 'play', className: 'dev-server-run' });
  const runLabel = runBtn.querySelector<HTMLElement>('.ui-btn-label');
  const chips = document.createElement('div');
  chips.className = 'dev-server-chips';
  const fixBtn = createUiButton({ label: ' ', size: 'sm', icon: 'sparkle', className: 'dev-server-fix' });
  const fixLabel = fixBtn.querySelector<HTMLElement>('.ui-btn-label');
  const menuBtn = createUiButton({ variant: 'icon', size: 'sm', icon: 'more-horizontal', className: 'dev-server-menu' });
  panelLabel(menuBtn, 'title', 'dev_server.menu');
  panelLabel(menuBtn, 'aria-label', 'dev_server.menu');
  bar.append(runBtn, chips, fixBtn, menuBtn);

  const indicator = document.createElement('button');
  indicator.type = 'button';
  indicator.className = 'dev-server-chip dev-server-indicator';
  indicator.hidden = true;
  const indicatorText = document.createElement('span');
  indicatorText.className = 'dev-server-chip-text';
  indicator.append(createDot(), indicatorText);

  function createDot() {
    const dot = document.createElement('span');
    dot.className = 'dev-server-dot';
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }

  const report = (error: unknown) => toast(
    error instanceof Error && error.message ? error.message : t('dev_server.error_generic'), { tone: 'error' },
  );

  /** One run or edit at a time: a second click while a dialog or a scan is open does nothing. */
  async function exclusive(task: () => Promise<void>) {
    if (busy) return;
    busy = true;
    render();
    try { await task(); } catch (error) { report(error); } finally { busy = false; render(); }
  }

  async function choose(folder: string, saved: ServerCommand[], submitLabel: string) {
    const platform = getPlatform();
    if (!platform) throw new Error(t('dev_server.not_ready'));
    const detected = await detectServers(platform, folder);
    const commands = await editCommands({ detected, saved, submitLabel });
    if (commands) await config.save(folder, commands);
    return commands;
  }

  async function launch(folder: string, commands: ServerCommand[]) {
    const others = servers.activeFolders().filter(item => item !== folder);
    let only = false;
    if (others.length && !servers.isActive(folder)) {
      const choice = await askConflict(folderName(folder), others.map(folderName).join(', '));
      if (choice === 'cancel') return;
      only = choice === 'only';
    }
    await servers.start(folder, commands, { only });
  }

  const run = (folder: string) => exclusive(async () => {
    const saved = await config.load(folder);
    const commands = saved.length ? saved : await choose(folder, [], t('dev_server.run'));
    if (commands) await launch(folder, commands);
  });

  const restart = (folder: string) => exclusive(async () => {
    const saved = await config.load(folder);
    await servers.restart(folder, saved.length ? saved : servers.list(folder));
  });

  const edit = (folder: string) => exclusive(async () => {
    const active = servers.isActive(folder);
    const commands = await choose(folder, await config.load(folder), t(active ? 'dev_server.save_restart' : 'dev_server.save'));
    if (commands && servers.isActive(folder)) await servers.restart(folder, commands);
  });

  function menuItems(folder: string): PopoverMenuItem[] {
    const active = servers.isActive(folder);
    const items: PopoverMenuItem[] = [
      { label: t('dev_server.stop'), icon: 'square', disabled: !active, onSelect: () => void servers.stop(folder).catch(report) },
      { label: t('dev_server.restart'), icon: 'rotate-ccw', disabled: !active || busy, onSelect: () => void restart(folder) },
      { label: t('dev_server.log'), icon: 'terminal', disabled: !servers.list(folder).length, onSelect: () => showLog(folder) },
      { label: t('dev_server.edit'), icon: 'pencil', disabled: busy, onSelect: () => void edit(folder) },
    ];
    const count = servers.activeFolders().length;
    if (count) {
      items.push({ separator: true }, {
        label: t('dev_server.stop_all'), icon: 'square', danger: true,
        description: t('dev_server.stop_all_detail', { count }),
        onSelect: () => void servers.stopAll().catch(report),
      });
    }
    return items;
  }

  /** The active chat's folder when it has servers, otherwise another folder that is still running. */
  function indicatorFolder() {
    const folder = getFolder();
    return folder && servers.isActive(folder) ? folder : servers.activeFolders()[0] ?? '';
  }

  runBtn.addEventListener('click', () => { const folder = getFolder(); if (folder) void run(folder); });
  fixBtn.addEventListener('click', () => { const folder = getFolder(); askFix(folder, failedServers(folder)); });
  menuBtn.addEventListener('click', () => {
    const folder = getFolder();
    if (folder) openMenu({ anchor: menuBtn, items: menuItems(folder), align: 'right' });
  });
  indicator.addEventListener('click', () => {
    const folder = indicatorFolder();
    if (!folder) return;
    const open = servers.list(folder).filter(item => item.url).map((item): PopoverMenuItem => ({
      label: t('dev_server.open', { address: hostOf(item.url) }), icon: 'globe',
      description: serverName(folder, item), onSelect: () => openBrowser(item.url),
    }));
    openMenu({
      anchor: indicator, align: 'right',
      items: [...open, ...(open.length ? [{ separator: true }] : []), ...menuItems(folder)],
    });
  });

  function createChip(folder: string, server: ServerView) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'dev-server-chip';
    chip.dataset.status = server.status;
    const name = serverName(folder, server);
    const text = document.createElement('span');
    text.className = 'dev-server-chip-text';
    text.textContent = server.url ? `${name} · ${hostOf(server.url)}` : name;
    chip.append(createDot(), text);
    const label = { name, status: t(`dev_server.status_${server.status}`) };
    const key = server.url ? 'dev_server.chip_open' : 'dev_server.chip_log';
    chip.title = t(key, label);
    chip.setAttribute('aria-label', chip.title);
    chip.addEventListener('click', () => {
      if (server.url) openBrowser(server.url);
      else showLog(folder, server.id);
    });
    return chip;
  }

  function renderIndicator() {
    const folder = indicatorFolder();
    indicator.hidden = !folder;
    if (!folder) return;
    const alive = servers.list(folder).filter(isAlive);
    const main = alive.find(item => item.url) ?? alive[0];
    const address = main.url ? hostOf(main.url) : t(`dev_server.status_${main.status}`);
    const place = folder === getFolder() ? '' : `${folderName(folder)} · `;
    const more = alive.length > 1 ? ` +${alive.length - 1}` : '';
    indicator.dataset.status = main.status;
    indicatorText.textContent = `${place}${address}${more}`;
    indicator.title = t('dev_server.indicator', { folder: folderName(folder) });
    indicator.setAttribute('aria-label', `${indicator.title}: ${indicatorText.textContent}`);
  }

  const expoDialog = createExpoDialog(host);
  let preview = '';
  let showing = '';
  const expoKey = (folder: string, server: ServerView) => JSON.stringify([folder, server.id, server.url, server.expo]);
  function updatePreview(key: string, url = '') {
    preview = key;
    bar.dataset.phoneOrigin = url ? new URL(url).origin : '';
    bar.dispatchEvent(new Event('expo-preview'));
  }

  function serverButtons(folder: string, server: ServerView) {
    const buttons = [createChip(folder, server)];
    const endpoint = server.expo;
    if (!endpoint || !isAlive(server) || server.status === 'stopping') return buttons;
    const key = expoKey(folder, server);
    const name = serverName(folder, server);
    const qr = createUiButton({ label: 'QR Expo', size: 'sm', className: 'expo-qr', title: name,
      onClick: () => {
        const platform = getPlatform();
        if (!platform) return;
        showing = key;
        void expoDialog.show(platform, endpoint, name);
      } });
    qr.disabled = !endpoint.port;
    const phone = createUiButton({ label: t('dev_server.expo_phone'), size: 'sm', className: 'expo-phone',
      title: name, onClick: () => {
        if (preview === key) updatePreview('');
        else {
          updatePreview(key, server.url);
          if (bar.dataset.pageOrigin !== bar.dataset.phoneOrigin) openBrowser(server.url);
        }
        render();
      } });
    phone.disabled = !server.url;
    phone.setAttribute('aria-pressed', String(preview === key));
    return [...buttons, qr, phone];
  }

  let rendered = '';
  function render() {
    const folder = getFolder();
    const list = folder ? servers.list(folder) : [];
    const available = (key: string) => list.some(server => isAlive(server) && server.status !== 'stopping' && expoKey(folder, server) === key);
    if (preview && !available(preview)) updatePreview('');
    if (showing && !available(showing)) { showing = ''; expoDialog.close(); }
    // Chat updates call this often; rebuild only when something visible changed, so focus is kept.
    const key = JSON.stringify([folder, busy, preview, list, servers.activeFolders().map(item => servers.list(item)), t('dev_server.run')]);
    if (key === rendered) return;
    rendered = key;
    bar.hidden = !folder;
    runBtn.hidden = list.length > 0 && list.every(isAlive);
    // Not `disabled`: the button must be able to take focus back when its dialog closes.
    runBtn.setAttribute('aria-busy', String(busy));
    if (runLabel) panelLabel(runLabel, 'textContent', 'dev_server.run');
    fixBtn.hidden = !list.some(server => server.status === 'failed');
    if (fixLabel) panelLabel(fixLabel, 'textContent', 'dev_server.ask_fix');
    chips.replaceChildren(...list.flatMap(server => serverButtons(folder, server)));
    renderIndicator();
  }

  onLocaleChange(render);
  servers.onChange(change => { if (change === 'state') render(); });
  render();
  function runExpo() {
    const folder = getFolder();
    if (!folder) return;
    const live = servers.list(folder).filter(isAlive);
    const port = live.find(server => server.expo?.port && server.status === 'running')?.expo?.port;
    if (port) openExpo?.(port);
    else if (!live.length) void run(folder);
    else toast(live.some(server => server.expo) ? 'Menunggu alamat Expo…' : 'Periksa perintah server Expo di Browser.');
  }
  return { bar, indicator, render, runExpo };
}
