// Right workspace panel shell: resizable drawer, 4 tabs with badges, persistence, and sidebar rail mode.

import { createIcon } from './icons.js';
import { createChangesTab } from './panel-changes.js';
import { createPlanTab } from './panel-plan.js';
import { createTerminalTab } from './panel-terminal.js';
import { createArtifactsTab } from './panel-artifacts.js';

export const DEFAULT_PANEL_WIDTH = 420;
export const MIN_PANEL_WIDTH = 320;
export const KEYBOARD_STEP = 16;

const WIDTH_KEY = 'stasiunai:panel-width';
const OPEN_KEY = 'stasiunai:panel-open';
const TAB_KEY = 'stasiunai:panel-tab';

const TABS = [
  { id: 'changes', label: 'Perubahan', icon: /** @type {const} */ ('git-diff'), hasBadge: true },
  { id: 'plan', label: 'Rencana', icon: /** @type {const} */ ('list-checks'), hasBadge: false },
  { id: 'terminal', label: 'Terminal', icon: /** @type {const} */ ('terminal'), hasBadge: false },
  { id: 'artifacts', label: 'Artifact', icon: /** @type {const} */ ('layers'), hasBadge: true },
];

const VALID_TABS = new Set(TABS.map((t) => t.id));

function readStorage(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

/**
 * Clamp panel width between 320px and 60% of the viewport width.
 * @param {number} width
 * @param {number} [viewportWidth]
 * @returns {number}
 */
export function clampPanelWidth(width, viewportWidth = window.innerWidth || 1280) {
  const max = Math.max(MIN_PANEL_WIDTH, Math.floor(viewportWidth * 0.6));
  return Math.max(MIN_PANEL_WIDTH, Math.min(Math.round(width), max));
}

/**
 * Create the collapsible, resizable right panel with 4 tabs.
 * @param {{
 *   shell: HTMLElement,
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   loadXtermImpl?: any,
 * }} opts
 */
export function createRightPanel(opts) {
  const { shell, getPlatform } = opts;

  // Toggle button for chat topbar
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'topbar-panel-btn';
  toggleBtn.appendChild(createIcon('panel-right', { size: 16 }));

  // Left-edge drag handle
  const resizer = document.createElement('div');
  resizer.className = 'panel-resizer';
  resizer.tabIndex = 0;
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.setAttribute('aria-label', 'Ubah lebar panel kanan');
  resizer.setAttribute('aria-valuemin', String(MIN_PANEL_WIDTH));

  // Main panel element
  const panelEl = document.createElement('aside');
  panelEl.className = 'right-panel';
  panelEl.setAttribute('aria-label', 'Panel ruang kerja');

  // Top tab bar
  const tabBar = document.createElement('div');
  tabBar.className = 'right-panel-tabs';
  tabBar.setAttribute('role', 'tablist');

  /** @type {Map<string, { btn: HTMLButtonElement, badge: HTMLSpanElement | null, pane: HTMLDivElement }>} */
  const tabRefs = new Map();

  const bodyEl = document.createElement('div');
  bodyEl.className = 'right-panel-body';

  for (const tab of TABS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'panel-tab-btn';
    btn.setAttribute('role', 'tab');
    btn.dataset.tab = tab.id;
    btn.title = tab.label;
    btn.setAttribute('aria-label', tab.label);
    btn.append(
      createIcon(tab.icon, { size: 14, className: 'panel-tab-icon' }),
      Object.assign(document.createElement('span'), { className: 'panel-tab-label', textContent: tab.label }),
    );

    let badge = null;
    if (tab.hasBadge) {
      badge = document.createElement('span');
      badge.className = 'panel-tab-badge';
      badge.hidden = true;
      btn.appendChild(badge);
    }

    btn.addEventListener('click', () => setTab(tab.id, true));
    tabBar.appendChild(btn);

    const pane = document.createElement('div');
    pane.className = 'panel-tab-pane';
    pane.setAttribute('role', 'tabpanel');
    pane.hidden = true;
    bodyEl.appendChild(pane);

    tabRefs.set(tab.id, { btn, badge, pane });
  }

  // Close button for the narrow-screen drawer (hidden on wide screens via CSS; kept outside the tablist).
  const headEl = document.createElement('div');
  headEl.className = 'right-panel-head';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'right-panel-close';
  closeBtn.title = 'Tutup panel';
  closeBtn.setAttribute('aria-label', 'Tutup panel');
  closeBtn.appendChild(createIcon('x', { size: 16 }));
  closeBtn.addEventListener('click', () => setOpen(false, true));
  headEl.append(tabBar, closeBtn);
  panelEl.append(headEl, bodyEl);

  function setBadge(tabId, count) {
    const ref = tabRefs.get(tabId);
    if (!ref?.badge) return;
    if (count > 0) {
      ref.badge.textContent = String(count);
      ref.badge.hidden = false;
    } else {
      ref.badge.textContent = '';
      ref.badge.hidden = true;
    }
  }

  // Instantiate tab modules
  const changesTab = createChangesTab(tabRefs.get('changes').pane, {
    getPlatform,
    dialogHost: shell,
    onCountChange: (count) => setBadge('changes', count),
  });
  const planTab = createPlanTab(tabRefs.get('plan').pane);
  const terminalTab = createTerminalTab(tabRefs.get('terminal').pane, {
    getPlatform,
    loadXtermImpl: opts.loadXtermImpl,
  });
  const artifactsTab = createArtifactsTab(tabRefs.get('artifacts').pane, {
    getPlatform,
    onCountChange: (count) => setBadge('artifacts', count),
  });

  // Restore saved state
  const savedWidth = Number(readStorage(WIDTH_KEY));
  let width = Number.isFinite(savedWidth) && savedWidth >= MIN_PANEL_WIDTH
    ? clampPanelWidth(savedWidth)
    : clampPanelWidth(DEFAULT_PANEL_WIDTH);
  const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 760px)').matches;
  let open = !narrow && readStorage(OPEN_KEY) === '1';
  const savedTab = readStorage(TAB_KEY);
  let activeTab = savedTab && VALID_TABS.has(savedTab) ? savedTab : 'changes';
  /** @type {import('./state.js').Conversation | null} */
  let currentConv = null;

  function setShellClass(name, active) {
    const parts = shell.className.split(/\s+/).filter((c) => c && c !== name);
    if (active) parts.push(name);
    shell.className = parts.join(' ');
  }

  function applyWidth(next, persist = false) {
    width = clampPanelWidth(next);
    if (typeof shell.style.setProperty === 'function') {
      shell.style.setProperty('--panel-width', `${width}px`);
    } else {
      shell.style['--panel-width'] = `${width}px`;
    }
    resizer.setAttribute('aria-valuenow', String(width));
    if (persist) writeStorage(WIDTH_KEY, String(width));
  }

  function notifyActiveTabVisibility() {
    if (!open) {
      terminalTab.onHide();
      return;
    }
    if (activeTab === 'changes') changesTab.onShow();
    else if (activeTab === 'plan') planTab.render(currentConv);
    else if (activeTab === 'terminal') terminalTab.onShow();
    else if (activeTab === 'artifacts') artifactsTab.onShow();
    if (activeTab !== 'terminal') terminalTab.onHide();
  }

  function setTab(nextTab, persist = true) {
    if (!VALID_TABS.has(nextTab)) return;
    activeTab = nextTab;
    for (const [id, ref] of tabRefs.entries()) {
      const selected = id === activeTab;
      ref.btn.setAttribute('aria-selected', String(selected));
      ref.btn.classList.toggle('is-active', selected);
      ref.pane.hidden = !selected;
    }
    if (persist) writeStorage(TAB_KEY, activeTab);
    notifyActiveTabVisibility();
  }

  function setOpen(next, persist = true) {
    open = Boolean(next);
    panelEl.hidden = !open;
    resizer.hidden = !open;
    setShellClass('is-panel-open', open);

    const label = open ? 'Tutup panel kanan' : 'Buka panel kanan';
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.setAttribute('aria-expanded', String(open));
    toggleBtn.classList.toggle('is-active', open);
    toggleBtn.title = `${label} (⌘.)`;

    if (persist && !(window.innerWidth <= 760)) writeStorage(OPEN_KEY, open ? '1' : '0');
    notifyActiveTabVisibility();
  }

  toggleBtn.addEventListener('click', () => setOpen(!open, true));
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.target?.closest?.('dialog[open]')) return;
    if (event.key !== '.' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (!event.repeat) setOpen(!open, true);
  }, { capture: true });

  // Pointer drag resizing (handle is on the left edge, so moving left widens the panel)
  let dragging = false;
  let startX = 0;
  let startWidth = width;
  let pointerId = null;

  function setDragClasses(active) {
    const rClasses = resizer.className.split(/\s+/).filter((c) => c && c !== 'is-dragging');
    if (active) rClasses.push('is-dragging');
    resizer.className = rClasses.join(' ');
    setShellClass('is-resizing-panel', active);
  }

  function endDrag() {
    if (!dragging) return;
    flushMove();
    dragging = false;
    pendingX = null;
    if (pointerId !== null && typeof resizer.releasePointerCapture === 'function') {
      try {
        resizer.releasePointerCapture(pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
    pointerId = null;
    setDragClasses(false);
    writeStorage(WIDTH_KEY, String(width));
  }

  resizer.addEventListener('pointerdown', (event) => {
    if (event.button && event.button !== 0) return;
    event.preventDefault();
    dragging = true;
    startX = event.clientX ?? 0;
    startWidth = width;
    pointerId = event.pointerId ?? null;
    if (pointerId !== null && typeof resizer.setPointerCapture === 'function') {
      try {
        resizer.setPointerCapture(pointerId);
      } catch {
        // Ignore capture errors in synthetic tests.
      }
    }
    setDragClasses(true);
  });

  // Coalesce moves into one layout per frame; a release missed over an iframe or
  // outside the window (buttons === 0, lost capture, blur) still ends the drag.
  let pendingX = null;
  let frame = 0;
  function flushMove() {
    frame = 0;
    if (!dragging || pendingX === null) return;
    const delta = startX - (pendingX);
    applyWidth(startWidth + delta, false);
  }

  resizer.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    if (event.buttons === 0) {
      endDrag();
      return;
    }
    pendingX = event.clientX ?? 0;
    if (typeof requestAnimationFrame !== 'function') flushMove();
    else if (!frame) frame = requestAnimationFrame(flushMove);
  });

  resizer.addEventListener('pointerup', endDrag);
  resizer.addEventListener('pointercancel', endDrag);
  resizer.addEventListener('lostpointercapture', endDrag);
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('blur', endDrag);

  resizer.addEventListener('dblclick', () => {
    applyWidth(DEFAULT_PANEL_WIDTH, true);
  });

  resizer.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      applyWidth(width + KEYBOARD_STEP, true);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      applyWidth(width - KEYBOARD_STEP, true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      applyWidth(MIN_PANEL_WIDTH, true);
    }
  });

  window.addEventListener('resize', () => {
    const clamped = clampPanelWidth(width);
    if (clamped !== width) applyWidth(clamped, false);
  });

  applyWidth(width, false);
  setTab(activeTab, false);
  setOpen(open, false);

  let lastConvKey = '';

  function setConversation(conv) {
    currentConv = conv;
    planTab.render(conv);

    const cwd = conv?.cwd || '~';
    const convKey = `${conv?.id || ''}|${cwd}`;
    if (convKey !== lastConvKey) {
      lastConvKey = convKey;
      changesTab.setCwd(cwd);
      terminalTab.setCwd(cwd);
      artifactsTab.setConversation(conv, { refreshNow: open });
      if (open && activeTab === 'changes') {
        void changesTab.refresh();
      }
    } else {
      // Keep artifacts synced when new file steps arrive during a conversation
      artifactsTab.setConversation(conv, { refreshNow: open });
    }
  }

  function onTurnDone(conv) {
    if (conv) currentConv = conv;
    planTab.render(currentConv);
    changesTab.onTurnDone();
    void artifactsTab.onTurnDone(conv || currentConv);
  }

  return {
    el: panelEl,
    resizer,
    toggleBtn,
    isOpen: () => open,
    setOpen,
    toggle: () => setOpen(!open, true),
    getTab: () => activeTab,
    setTab,
    getWidth: () => width,
    setWidth: (next) => applyWidth(next, true),
    setConversation,
    onTurnDone,
    refreshTheme: () => terminalTab.refreshTheme(),
    refreshChanges: () => changesTab.refresh(),
  };
}
