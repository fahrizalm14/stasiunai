import { refreshPanelLabels } from './panel-language.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
// Resizable workspace drawer, visibility and conversation integration.

import { createIcon } from './icons.js';
import { createChangesTab } from './panel-changes.js';
import { createPlanTab } from './panel-plan.js';
import { createTerminalTab } from './panel-terminal.js';
import { createArtifactsTab } from './panel-artifacts.js';
import { createPanelNavigation } from './panel-navigation.js';
import { createTasksTab } from './task-panel.js';
import { createSideChatTab } from './panel-side-chat.js';
import { createGitGraphTab } from './panel-git-graph.js';
import { isEmptyDraft } from './state.js';

export const DEFAULT_PANEL_WIDTH = 260;
export const MIN_PANEL_WIDTH = 220;
export const KEYBOARD_STEP = 16;

const WIDTH_KEY = 'stasiunai:panel-width';
const OPEN_KEY = 'stasiunai:panel-open';
const TAB_KEY = 'stasiunai:panel-tab';
const TABS_KEY = 'stasiunai:panel-tabs';
const CHAT_TABS_PREFIX = 'stasiunai:panel-tabs:';

/**
 * True when the event target sits inside a modal dialog. The artifact viewer is a
 * non-modal `<dialog open>` while docked, so `dialog[open]` alone is too broad.
 * @param {EventTarget | null} target
 */
export function isInModalDialog(target) {
  const dialog = /** @type {Element | null} */ (target)?.closest?.('dialog[open]');
  if (!dialog) return false;
  try {
    return dialog.matches(':modal');
  } catch {
    return dialog.getAttribute('role') !== 'region';
  }
}

function readOpenTabs() {
  try {
    const tabs = JSON.parse(readStorage(TABS_KEY));
    return Array.isArray(tabs) ? tabs : [];
  } catch {
    return [];
  }
}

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
 * Clamp panel width between 220px (same as the left sidebar) and 60% of the viewport width.
 * @param {number} width
 * @param {number} [viewportWidth]
 * @returns {number}
 */
export function clampPanelWidth(width, viewportWidth = window.innerWidth || 1280) {
  const max = Math.max(MIN_PANEL_WIDTH, Math.floor(viewportWidth * 0.6));
  return Math.max(MIN_PANEL_WIDTH, Math.min(Math.round(width), max));
}

/**
 * Create the collapsible, resizable right workspace panel.
 * @param {{
 *   shell: HTMLElement,
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   loadXtermImpl?: any,
 *   revealTaskMessage?: (messageId: string, stepId?: string) => void,
 *   taskControls?: import('./task-panel.js').TaskControls,
 *   getBackgroundWork?: () => ReturnType<typeof import('../core/background-work.js').createBackgroundWork> | null,
 *   createMemoryTab?: (view: HTMLElement, deps: { onCountChange: (count: number) => void }) =>
 *     { setConversation(conv: any): void, onShow(): void, onHide(): void, refresh(): Promise<void> },
 *   onSideChatClose?: () => void,
 *   onSideChatSend?: (text: string) => void,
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

  /** @type {import('./state.js').Conversation | null} */
  let currentConv = null;
  let draftView = false;
  let tabConversationId = '';
  const conversationTabs = new WeakMap();
  function saveConversationTabs(conv) {
    const tabs = navigation.getTabs();
    conversationTabs.set(conv, tabs);
    if (conv.persisted) writeStorage(CHAT_TABS_PREFIX + conv.id, JSON.stringify(tabs));
  }
  function readConversationTabs(conv) {
    if (conversationTabs.has(conv)) return conversationTabs.get(conv);
    try {
      const tabs = conv.persisted ? JSON.parse(readStorage(CHAT_TABS_PREFIX + conv.id)) : null;
      // Side chats live in memory and cannot be restored after app restart.
      const opened = Array.isArray(tabs?.opened) ? tabs.opened.filter(id => id !== 'side') : [];
      return { ...tabs, opened, active: tabs?.active === 'side' ? opened.at(-1) : tabs?.active };
    } catch {
      return {};
    }
  }
  const navigation = createPanelNavigation({
    active: readStorage(TAB_KEY),
    opened: readOpenTabs(),
    onSelect(active, opened, persist) {
      if (persist && currentConv) saveConversationTabs(currentConv);
      else if (persist) {
        writeStorage(TAB_KEY, active);
        writeStorage(TABS_KEY, JSON.stringify(opened));
      }
      notifyActiveTabVisibility();
    },
    onClosePanel() {
      setOpen(false);
      toggleBtn.focus();
    },
    async openFile() {
      const cwd = currentConv?.cwd || '~';
      const platform = getPlatform();
      if (!platform || platform.kind === 'fake') {
        navigation.showFileError('Folder lokal tersedia di app desktop atau mode bridge.');
        return;
      }
      navigation.showFileError('');
      try {
        const path = cwd === '~' || cwd.startsWith('~/') ? (await platform.fs.home()) + cwd.slice(1) : cwd;
        await platform.app.openPath(path);
      } catch {
        if (cwd === (currentConv?.cwd || '~')) navigation.showFileError('Folder proyek gagal dibuka.');
      }
    },
    openWeb: () => artifactsTab.focusWebPreview(),
    openArtifact: path => artifactsTab.selectArtifact(path),
  });
  panelEl.append(navigation.head, navigation.body);

  const changesTab = createChangesTab(navigation.getView('changes'), {
    getPlatform,
    dialogHost: shell,
    onCountChange: count => navigation.setCount('changes', count),
  });
  const planTab = createPlanTab(navigation.getView('plan'));
  const tasksTab = createTasksTab(
    navigation.getView('tasks'), opts.revealTaskMessage ?? (() => {}), opts.getBackgroundWork ?? null,
    { survivesClose: () => Boolean(getPlatform()?.sessions), ...opts.taskControls },
  );
  const renderTasks = conv => navigation.setCount('tasks', tasksTab.render(conv));
  const terminalTab = createTerminalTab(navigation.getView('terminal'), {
    getPlatform,
    loadXtermImpl: opts.loadXtermImpl,
  });
  const artifactsTab = createArtifactsTab(navigation.getView('artifacts'), {
    getPlatform,
    getWorkspace: opts.getWorkspace,
    onItemsChange: items => navigation.setArtifacts(items),
  });
  const memoryTab = opts.createMemoryTab?.(navigation.getView('memory'), {
    onCountChange: count => navigation.setCount('memory', count),
  }) ?? null;
  const sideChatTab = createSideChatTab(navigation.getView('side'), {
    onClose: () => opts.onSideChatClose?.(),
    onSend: text => opts.onSideChatSend?.(text),
  });
  const gitGraphTab = createGitGraphTab(navigation.getView('graph'), { getPlatform });

  // Restore saved state
  const savedWidth = Number(readStorage(WIDTH_KEY));
  let width = Number.isFinite(savedWidth) && savedWidth >= MIN_PANEL_WIDTH
    ? clampPanelWidth(savedWidth)
    : clampPanelWidth(DEFAULT_PANEL_WIDTH);
  let open = false;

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

  let requestedChange = '';
  function notifyActiveTabVisibility() {
    const activeTab = open ? navigation.getActive() : null;
    if (activeTab !== 'terminal') terminalTab.onHide();
    if (activeTab !== 'artifacts') artifactsTab.onHide();
    if (activeTab !== 'memory') memoryTab?.onHide();
    if (activeTab === 'changes') {
      changesTab.onShow(requestedChange);
      requestedChange = '';
    } else if (activeTab === 'plan') planTab.render(currentConv);
    else if (activeTab === 'graph') gitGraphTab.refresh();
    else if (activeTab === 'terminal') terminalTab.onShow();
    else if (activeTab === 'artifacts') artifactsTab.onShow();
    else if (activeTab === 'memory') memoryTab?.onShow();
    else if (activeTab === '') {
      void changesTab.refresh({ loadSelected: false });
      artifactsTab.onShow();
    }
  }

  function setOpen(next, persist = true) {
    open = Boolean(next);
    panelEl.hidden = !open;
    resizer.hidden = !open;
    setShellClass('is-panel-open', open);

    translateToggle();
    toggleBtn.setAttribute('aria-expanded', String(open));
    toggleBtn.classList.toggle('is-active', open);

    if (persist && !draftView && !(window.innerWidth <= 760)) writeStorage(OPEN_KEY, open ? '1' : '0');
    notifyActiveTabVisibility();
  }

  function translateToggle() {
    const label = t(open ? 'panel.close' : 'panel.open');
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.title = `${label} (⌘.)`;
  }

  onLocaleChange(() => {
    translateToggle();
    refreshPanelLabels(panelEl);
  });

  toggleBtn.addEventListener('click', () => setOpen(!open, true));
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented || isInModalDialog(event.target)) return;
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
  navigation.setFolder('~');
  setOpen(open, false);

  let lastConvKey = '';

  function setConversation(conv) {
    const switched = conv !== currentConv;
    const restoreOpen = (!currentConv && !open) || draftView;
    const draftSent = !switched && draftView && conv?.messages.some(message => message.role === 'user');
    if (switched && currentConv) saveConversationTabs(currentConv);
    currentConv = conv;
    if (switched) {
      draftView = Boolean(conv && isEmptyDraft(conv));
      navigation.restoreTabs(conv ? readConversationTabs(conv) : {});
      requestedChange = '';
      if (navigation.getActive() !== 'terminal') terminalTab.onHide();
    } else if (conv && conv.id !== tabConversationId) {
      saveConversationTabs(conv);
    }
    if (conv?.messages.length) draftView = false;
    tabConversationId = conv?.id ?? '';
    planTab.render(conv);
    gitGraphTab.render(conv);
    renderTasks(conv);
    memoryTab?.setConversation(conv);
    changesTab.setWorktree(conv?.worktree ?? null, conv?.title ?? '');
    changesTab.setActivity(conv);

    const cwd = conv?.cwd || '~';
    const convKey = `${conv?.id || ''}|${cwd}`;
    if (convKey !== lastConvKey) {
      lastConvKey = convKey;
      changesTab.setCwd(cwd);
      terminalTab.setCwd(cwd);
      artifactsTab.setConversation(conv, {
        refreshNow: !switched && open && ['', 'artifacts'].includes(navigation.getActive()),
      });
      navigation.setFolder(cwd);
      const activeTab = navigation.getActive();
      if (!switched && open && (activeTab === 'changes' || activeTab === '')) {
        void changesTab.refresh({ loadSelected: activeTab === 'changes' });
      }
    }
    if (switched || draftSent) {
      if (draftView || !conv) setOpen(false, false);
      else if (restoreOpen && (switched || !open)) setOpen(!(window.innerWidth <= 760) && readStorage(OPEN_KEY) === '1', false);
      else notifyActiveTabVisibility();
    }
  }

  function updateTurn({ conversation, stepsChanged, planChanged, artifactsChanged }) {
    if (conversation !== currentConv) return;
    if (stepsChanged) renderTasks(conversation);
    if (planChanged) planTab.render(conversation);
    if (artifactsChanged) artifactsTab.setConversation(conversation, {
      refreshNow: open && ['', 'artifacts'].includes(navigation.getActive()),
    });
  }

  function onTurnDone(conv) {
    const completed = conv || currentConv;
    if (completed === currentConv) {
      planTab.render(currentConv);
      changesTab.onTurnDone({ loadSelected: open && navigation.getActive() === 'changes' });
      if (open && navigation.getActive() === 'graph') gitGraphTab.refresh();
    }
    void artifactsTab.onTurnDone(completed).catch(() => {});
  }

  /** Open the panel on the Artefak tab and preview one artifact (used by links in the chat). */
  async function openArtifactPreview(path) {
    if (!open) setOpen(true, true);
    navigation.select('artifacts');
    return artifactsTab.openPath(path);
  }

  /** Open the panel on the Artefak tab and preview a validated workspace file. */
  async function openWorkspaceArtifact(path) {
    if (!open) setOpen(true, true);
    navigation.select('artifacts');
    return artifactsTab.openWorkspaceFile(path);
  }

  return {
    openArtifact: openArtifactPreview,
    openWorkspaceArtifact,
    openChanges(path = '') {
      requestedChange = path;
      navigation.select('changes');
      if (!open) setOpen(true, true);
    },
    el: panelEl,
    resizer,
    toggleBtn,
    isOpen: () => open,
    setOpen,
    toggle: () => setOpen(!open, true),
    getTab: navigation.getActive,
    setTab: (id, persist = true) => navigation.select(id, { persist }),
    getWidth: () => width,
    /** Renders the chat's side chat (or null) in the Side chat tab. */
    renderSideChat: chat => sideChatTab.render(chat),
    /** Opens the panel on the Side chat tab, e.g. after `/btw`. */
    showSideChat() {
      if (!open) setOpen(true, true);
      navigation.select('side');
    },
    setWidth: (next) => applyWidth(next, true),
    setConversation,
    updateTurn,
    onTurnDone,
    refreshTheme: () => terminalTab.refreshTheme(),
    refreshChanges: () => changesTab.refresh(),
    refreshMemory: () => memoryTab?.refresh(),
    reviewMemory(conversationId) {
      setOpen(true);
      navigation.select('memory');
      memoryTab?.review(conversationId);
    },
  };
}
