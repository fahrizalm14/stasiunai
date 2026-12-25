import { panelLabel } from './panel-language.js';
import { t } from '../core/i18n/index.js';
// Terminal tab: lazy-loaded xterm.js (with SRI) + FitAddon, PTY per folder, up to 4 concurrent terminals.

import { createIcon } from './icons.js';
import { createSpinner } from './spinner.js';
import { loadXterm, readTerminalFont, readTerminalTheme } from './terminal-assets.js';

export const MAX_TERMINALS = 4;
export { XTERM_ASSETS } from './terminal-assets.js';

const UNAVAILABLE = 'Terminal tidak tersedia di mode ini (butuh app desktop atau node-pty).';

function folderLabel(cwd) {
  if (!cwd || cwd === '~') return '~';
  const parts = cwd.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || cwd;
}

/**
 * Create the Terminal tab view.
 * @param {HTMLElement} container
 * @param {{
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   loadXtermImpl?: typeof loadXterm,
 * }} opts
 */
export function createTerminalTab(container, opts) {
  container.className = 'panel-tab-view panel-terminal';

  const tabBar = document.createElement('div');
  tabBar.className = 'term-tabbar';

  const tabList = document.createElement('div');
  tabList.className = 'term-tablist';
  tabList.setAttribute('role', 'tablist');

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'panel-icon-btn term-add-btn';
  panelLabel(addBtn, 'aria-label', 'panel.static.25');
  panelLabel(addBtn, 'title', 'panel.static.25');
  addBtn.appendChild(createIcon('plus', { size: 14 }));

  tabBar.append(tabList, addBtn);

  const stage = document.createElement('div');
  stage.className = 'term-stage';

  const statusWrap = document.createElement('div');
  statusWrap.className = 'panel-empty term-status';
  statusWrap.hidden = true;

  container.replaceChildren(tabBar, statusWrap, stage);

  /**
   * @typedef {{
   *   id: number,
   *   cwd: string,
   *   label: string,
   *   hostEl: HTMLDivElement,
   *   term: any,
   *   fit: any,
   *   pty: import('../platform/contract.js').PtyHandle,
   *   exited: boolean,
   * }} TermSession
   */

  /** @type {TermSession[]} */
  const sessions = [];
  let nextTermId = 1;
  let activeId = null;
  const lastActiveByCwd = new Map();
  let currentCwd = '~';
  let visible = false;
  let xtermMod = null;
  let loading = false;
  const failures = new Map();

  const loader = opts.loadXtermImpl || loadXterm;

  /** @param {string} text @param {{loading?: boolean, retryCwd?: string, key?: string, params?: any}} [options] */
  function showStatus(text, { loading: isSpinner = false, retryCwd, key, params } = {}) {
    statusWrap.hidden = !text && !key;
    if (statusWrap.hidden) {
      statusWrap.replaceChildren();
      return;
    }
    const message = document.createElement('span');
    if (key) panelLabel(message, 'textContent', key, params);
    else message.textContent = text;
    statusWrap.replaceChildren(...(isSpinner ? [createSpinner({ size: 14 }), message] : [message]));
    if (retryCwd) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'panel-btn-ghost';
      panelLabel(retry, 'textContent', 'panel.static.26');
      retry.addEventListener('click', () => void spawnTerminal(retryCwd));
      statusWrap.appendChild(retry);
    }
  }

  function fitActive() {
    if (!visible) return;
    const active = sessions.find((s) => s.id === activeId);
    if (!active) return;
    try {
      active.fit.fit();
      if (!active.exited && active.term.cols > 0 && active.term.rows > 0) {
        active.pty.resize(active.term.cols, active.term.rows).catch(() => {});
      }
    } catch {
      // Ignore resize errors when element is zero-sized.
    }
  }

  /** @type {ResizeObserver | null} */
  let resizeObserver = null;
  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver(() => fitActive());
    resizeObserver.observe(stage);
  }

  /** Terminals belong to a folder: another project's tabs are neither listed nor counted. */
  const sessionsHere = () => sessions.filter(session => session.cwd === currentCwd);

  function renderTabs() {
    const here = sessionsHere();
    addBtn.disabled = here.length >= MAX_TERMINALS || loading;
    addBtn.title = here.length >= MAX_TERMINALS
      ? `Maksimal ${MAX_TERMINALS} terminal aktif`
      : t('panel.static.25');

    const frag = document.createDocumentFragment();
    for (const sess of here) {
      const item = document.createElement('div');
      item.className = sess.id === activeId ? 'term-tab is-active' : 'term-tab';

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'term-tab-btn';
      selectBtn.setAttribute('role', 'tab');
      selectBtn.setAttribute('aria-selected', String(sess.id === activeId));
      selectBtn.title = sess.cwd;
      selectBtn.textContent = sess.exited ? `${sess.label} (selesai)` : sess.label;
      selectBtn.addEventListener('click', () => activateSession(sess.id));

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'term-tab-close';
      panelLabel(closeBtn, 'aria-label', 'terminal.close_named', { name: sess.label });
      panelLabel(closeBtn, 'title', 'panel.static.27');
      closeBtn.appendChild(createIcon('x', { size: 12 }));
      closeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void closeSession(sess.id);
      });

      item.append(selectBtn, closeBtn);
      frag.appendChild(item);
    }
    tabList.replaceChildren(frag);
  }

  function activateSession(id) {
    activeId = id;
    for (const sess of sessions) {
      sess.hostEl.hidden = sess.id !== id;
    }
    renderTabs();
    const active = sessions.find((s) => s.id === id);
    if (active) {
      lastActiveByCwd.set(active.cwd, id);
      showStatus('');
      fitActive();
      if (visible) active.term.focus?.();
    }
  }

  function closeSession(id) {
    const idx = sessions.findIndex(s => s.id === id);
    if (idx === -1) return;
    const [sess] = sessions.splice(idx, 1);
    if (lastActiveByCwd.get(sess.cwd) === id) lastActiveByCwd.delete(sess.cwd);
    const shouldKill = !sess.exited;
    sess.exited = true;
    if (shouldKill) void sess.pty.kill().catch(() => {});
    try {
      sess.term.dispose?.();
    } catch {
      // A partially initialized terminal may have no view to dispose.
    } finally {
      sess.hostEl.remove();
    }

    if (activeId === id) {
      const next = sessions.find(session => session.cwd === currentCwd);
      activeId = next?.id ?? null;
      if (next) activateSession(next.id);
    }
    renderTabs();
    if (activeId === null && !loading) showStatus('', { key: 'panel.remaining.15' });
  }

  async function spawnTerminal(cwd) {
    const platform = opts.getPlatform();
    if (!platform || loading || sessionsHere().length >= MAX_TERMINALS) return;
    /** @type {(import('../platform/contract.js').PtyHandle & { onError?: (listener: (error: Error) => void) => void }) | undefined} */
    let pty;
    let sess;
    let discarded = false;
    let failure = '';
    let exit = null;
    let buffered = '';
    let reportFailure;
    const failed = new Promise(resolve => { reportFailure = resolve; });
    const fail = (message) => {
      if (failure || discarded) return;
      failure = message;
      failures.set(cwd, message);
      if (sess && sessions.includes(sess)) closeSession(sess.id);
      if (visible && currentCwd === cwd) showStatus(message, { retryCwd: cwd });
      reportFailure(null);
    };
    const onExit = ({ exitCode }) => {
      if (discarded || sess?.exited) return;
      if (exitCode != null && exitCode !== 0 && performance.now() - spawnedAt < 1000) {
        if (sess) sess.exited = true;
        fail(UNAVAILABLE);
        return;
      }
      exit = { exitCode };
      if (sess) {
        sess.exited = true;
        sess.term.write(`\r\n[Proses berakhir dengan kode ${exitCode ?? 0}]\r\n`);
        renderTabs();
      }
    };

    failures.delete(cwd);
    loading = true;
    renderTabs();
    showStatus('', { loading: true, key: 'panel.remaining.16' });
    const spawnedAt = performance.now();
    try {
      pty = platform.pty.spawn({ cwd, cols: 80, rows: 24 });
      pty.onError?.(() => fail(UNAVAILABLE));
      pty.onExit(onExit);
      pty.onData(data => {
        if (discarded || failure || exit || sess?.exited) return;
        if (sess) sess.term.write(data);
        else buffered = (buffered + data).slice(-64 * 1024);
      });
    } catch {
      fail(UNAVAILABLE);
    }

    try {
      if (failure) return;
      xtermMod = xtermMod || await Promise.race([loader(), failed]);
      if (failure || cwd !== currentCwd) return;
      const hostEl = document.createElement('div');
      hostEl.className = 'term-instance';
      const term = new xtermMod.Terminal({
        fontFamily: readTerminalFont(),
        fontSize: 12,
        lineHeight: 1.35,
        cursorBlink: true,
        theme: readTerminalTheme(),
      });
      const fit = new xtermMod.FitAddon();
      const id = nextTermId++;
      const base = folderLabel(cwd);
      const sameCount = sessions.filter(s => s.cwd === cwd).length;
      const label = sameCount > 0 ? `${base} (${sameCount + 1})` : base;
      sess = { id, cwd, label, hostEl, term, fit, pty, exited: false };
      sessions.push(sess);
      stage.appendChild(hostEl);
      term.loadAddon?.(fit);
      term.open(hostEl);
      if (buffered) term.write(buffered);
      buffered = '';
      term.onData((data) => {
        if (!sess.exited) pty.write(data).catch(() => {});
      });
      if (exit) onExit(exit);
      activateSession(id);
    } catch (err) {
      fail(err?.message || t('panel.remaining.17'));
    } finally {
      if (!sess && !exit) {
        discarded = true;
        void pty?.kill().catch(() => {});
      }
      loading = false;
      renderTabs();
      if (cwd !== currentCwd) ensureForCurrentCwd();
    }
  }

  addBtn.addEventListener('click', () => {
    void spawnTerminal(currentCwd);
  });

  function ensureForCurrentCwd() {
    if (!visible || loading) return;
    const matchesCwd = (session) => session.cwd === currentCwd && !session.exited;
    const existing = sessions.find((session) => session.id === lastActiveByCwd.get(currentCwd) && matchesCwd(session))
      ?? sessions.find(matchesCwd);
    if (existing) {
      activateSession(existing.id);
      return;
    }
    const failure = failures.get(currentCwd);
    if (failure) {
      showStatus(failure, { retryCwd: currentCwd });
    } else if (sessionsHere().length < MAX_TERMINALS) {
      void spawnTerminal(currentCwd);
    } else {
      showStatus('', { key: 'terminal.limit', params: { count: MAX_TERMINALS } });
    }
  }

  return {
    setCwd(cwd) {
      const next = cwd || '~';
      if (next === currentCwd) return;
      currentCwd = next;
      activateSession(null);
      ensureForCurrentCwd();
    },
    onShow() {
      visible = true;
      for (const sess of sessions) {
        if (sess.term?.options) sess.term.options.theme = readTerminalTheme();
      }
      ensureForCurrentCwd();
      fitActive();
    },
    onHide() {
      visible = false;
    },
    refreshTheme() {
      const theme = readTerminalTheme();
      for (const sess of sessions) {
        if (sess.term?.options) sess.term.options.theme = theme;
      }
    },
    destroy() {
      resizeObserver?.disconnect();
    },
  };
}
