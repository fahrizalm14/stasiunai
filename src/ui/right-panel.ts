import { isFreeChat } from './free-chat.js';
import { createUiButton } from './primitives.js';
import { documentKindForPath } from '../core/documents/document-kinds.js';
import { refreshPanelLabels } from './panel-language.js';
import { onLocaleChange, t } from '../core/i18n/index.js';
// Resizable workspace drawer, visibility and conversation integration.

import { createIcon } from './icons.js';
import { glideColumns } from './motion.js';
import { createChangesTab } from './panel-changes.js';
import { createChatPullRequestPanel, type ChatPullRequestStore } from './panel-chat-pull-requests.js';
import { createPlanTab } from './panel-plan.js';
import { createTerminalTab } from './panel-terminal.js';
import { openMacTerminal } from './mac-terminal.js';
import { createArtifactsTab } from './panel-artifacts.js';
import { createBrowserTab } from './panel-browser.js';
import { createPanelNavigation } from './panel-navigation.js';
import { createPopover } from './popover.js';
import { createTasksTab } from './task-panel.js';
import type { TaskControls } from './task-panel.js';
import type { AppsTab } from './panel-apps.js';
import { createSideChatTab } from './panel-side-chat.js';
import type { SideChatView } from './panel-side-chat.js';
import { createGitGraphTab } from './panel-git-graph.js';
import { createIssuesTab } from './panel-issues.js';
import { isEmptyDraft } from './state.js';
import type { Conversation, Project } from './state.js';
import { createPanelRepos, type RecordPullRequest } from './panel-repos.js';
import { worktreeGroupMembersFor } from './worktree-group-helpers.js';
import { normalizeWorkFolder } from '../core/background-work.js';
import type { createBackgroundWork } from '../core/background-work.js';
import type { IssueDetail } from '../core/issues.js';
import { parseGitHubLink } from '../core/github-links.js';
import type { WorkspaceFiles } from '../core/workspace-files.js';
import type { AgentBrowserApi, AgentBrowserPlatform } from '../platform/agent-browser.js';
import type { Platform } from '../platform/contract.js';
import type { HostPlatform } from '../platform/sessions.js';
import type { loadXterm } from './terminal-assets.js';
import type { MemoryTabConversation } from './panel-memory.js';

export const DEFAULT_PANEL_WIDTH = 260;
export const MIN_PANEL_WIDTH = 220;
export const KEYBOARD_STEP = 16;

const WIDTH_KEY = 'stasiunai:panel-width';
const OPEN_KEY = 'stasiunai:panel-open';
const TAB_KEY = 'stasiunai:panel-tab';
const TABS_KEY = 'stasiunai:panel-tabs';
const CHAT_TABS_PREFIX = 'stasiunai:panel-tabs:';

interface StoredTabsState {
  active?: string;
  opened?: string[];
  folders?: Record<string, { active?: string; opened?: string[] }>;
}

/**
 * True when the event target sits inside a modal dialog. The artifact viewer is a
 * non-modal `<dialog open>` while docked, so `dialog[open]` alone is too broad.
 */
export function isInModalDialog(target: EventTarget | null): boolean {
  const dialog = target && typeof (target as Element).closest === 'function'
    ? (target as Element).closest('dialog[open]')
    : null;
  if (!dialog) return false;
  try {
    return dialog.matches(':modal');
  } catch {
    return dialog.getAttribute('role') !== 'region';
  }
}

function readOpenTabs(): string[] {
  try {
    const raw = readStorage(TABS_KEY);
    if (!raw) return [];
    const tabs: unknown = JSON.parse(raw);
    return Array.isArray(tabs) ? tabs.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors in restricted frames.
  }
}

/**
 * Clamp panel width between 220px (same as the left sidebar) and 60% of the viewport width.
 */
export function clampPanelWidth(width: number, viewportWidth: number = window.innerWidth || 1280): number {
  const max = Math.max(MIN_PANEL_WIDTH, Math.floor(viewportWidth * 0.6));
  return Math.max(MIN_PANEL_WIDTH, Math.min(Math.round(width), max));
}

export interface RightPanelMemoryTab {
  setConversation(conv: MemoryTabConversation | null): void;
  onShow(): void;
  onHide(): void;
  refresh(): Promise<void>;
  review?: (conversationId: string) => void;
}

export interface RightPanelOptions {
  shell: HTMLElement;
  getPlatform: () => Platform | null;
  getPullRequestStore?: () => ChatPullRequestStore | null;
  persistPullRequestChat?: (conv: Conversation) => Promise<void>;
  getWorkspace?: () => Pick<WorkspaceFiles, 'list' | 'capture'> | null;
  onOpenDocument?: (path: string) => Promise<boolean | 'denied'> | boolean | 'denied';
  loadXtermImpl?: typeof loadXterm;
  getOriginFolder?: (conv: Conversation) => string;
  getProject?: (conv: Conversation) => Project | null;
  /** Titles of chats with a running turn in the checkout at a path. */
  checkoutUsers?: (path: string) => readonly string[];
  revealTaskMessage?: (messageId: string, stepId?: string) => void;
  taskControls?: TaskControls;
  getBackgroundWork?: () => ReturnType<typeof createBackgroundWork> | null;
  createMemoryTab?: (view: HTMLElement, deps: { onCountChange: (count: number) => void }) => RightPanelMemoryTab;
  createAppsTab?: (view: HTMLElement, deps: { show: () => void; onCountChange: (count: number) => void }) => AppsTab;
  /** Dev server controls for the Browser tab. */
  devices?: { el: HTMLElement; onShow(): void; onHide(): void };
  browserRunBar?: HTMLElement;
  /** Agent access to the Browser tab. */
  browserAgent?: {
    bar: HTMLElement;
    beforeOpen: (owner: object, url: string) => Promise<void> | null;
    isUsingBrowser?: (conv: object) => boolean;
  };
  onPickBrowserElement?: (text: string) => void;
  onSideChatClose?: () => void;
  onSideChatSend?: (text: string) => void;
  onWorkOnIssue?: (issue: IssueDetail, conv: Conversation | null) => Promise<unknown>;
  onAddIssue?: (issue: IssueDetail) => boolean;
}

/**
 * Create the collapsible, resizable right workspace panel.
 */
export function createRightPanel(opts: RightPanelOptions) {
  const { shell, getPlatform } = opts;

  // Toggle button for chat topbar
  const toggleBtn = createUiButton({ variant: 'custom', className: 'topbar-panel-btn' });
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

  let currentConv: Conversation | null = null;
  let currentCwd = '~';
  let draftView = false;
  let tabConversationId = '';
  const conversationTabs = new WeakMap<Conversation, Map<string, { active?: string; opened?: string[] }>>();
  function readStoredTabs(id: string): StoredTabsState {
    try {
      const raw = readStorage(CHAT_TABS_PREFIX + id);
      if (!raw) return {};
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as StoredTabsState) : {};
    } catch {
      return {};
    }
  }
  function saveConversationTabs(conv: Conversation, cwd: string) {
    const tabs = navigation.getTabs();
    let byFolder = conversationTabs.get(conv);
    if (!byFolder) {
      byFolder = new Map();
      conversationTabs.set(conv, byFolder);
    }
    byFolder.set(cwd, tabs);
    if (conv.persisted) {
      const folders = { ...readStoredTabs(conv.id).folders, [cwd]: tabs };
      writeStorage(CHAT_TABS_PREFIX + conv.id, JSON.stringify({ folders }));
    }
  }
  function readConversationTabs(conv: Conversation, cwd: string): { active?: string; opened: string[] } {
    const cached = conversationTabs.get(conv)?.get(cwd);
    if (cached) {
      const opened = Array.isArray(cached.opened) ? cached.opened.filter(id => id !== 'side') : [];
      return { active: cached.active, opened };
    }
    const stored = conv.persisted ? readStoredTabs(conv.id) : {};
    const tabs = stored.folders ? stored.folders[cwd] : stored;
    if (!stored.folders && Array.isArray(stored.opened)) {
      writeStorage(CHAT_TABS_PREFIX + conv.id, JSON.stringify({ folders: { [cwd]: stored } }));
    }
    // Side chats live in memory and cannot be restored after app restart.
    const opened = Array.isArray(tabs?.opened) ? tabs.opened.filter(id => id !== 'side') : [];
    return { active: tabs?.active, opened };
  }
  const chatPullRequests = opts.getPullRequestStore ? createChatPullRequestPanel({
    shell, getStore: opts.getPullRequestStore, getPlatform, persistChat: opts.persistPullRequestChat,
  }) : null;
  const navigation = createPanelNavigation({
    shell,
    pullRequests: chatPullRequests?.el,
    active: readStorage(TAB_KEY) ?? '',
    opened: readOpenTabs(),
    onSelect(active, opened, persist) {
      if (persist && currentConv) saveConversationTabs(currentConv, currentCwd);
      else if (persist) {
        writeStorage(TAB_KEY, active);
        writeStorage(TABS_KEY, JSON.stringify(opened));
      }
      // Restoring another chat's tabs only hides the tab; closing it ends or returns its view.
      if (persist && !opened.includes('apps')) appsTab?.onClose();
      notifyActiveTabVisibility();
    },
    onClosePanel() {
      setOpen(false);
      toggleBtn.focus();
    },
    async openFile() {
      const cwd = currentCwd;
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
        if (cwd === currentCwd) navigation.showFileError('Folder proyek gagal dibuka.');
      }
    },
    openArtifact: path => artifactsTab.selectArtifact(path),
  });
  panelEl.append(navigation.head, navigation.body);

  const recorderFor = (conv: Conversation | null): RecordPullRequest | undefined => {
    const source = opts.getPullRequestStore?.();
    const id = conv?.id;
    if (!chatPullRequests || !source || !id) return undefined;
    return async (url, title, originPath) => {
      if (!conv.persisted) await opts.persistPullRequestChat?.(conv);
      await chatPullRequests.recordCreated(source, conv.id, url, title, originPath ?? null);
    };
  };
  const repos = createPanelRepos({
    host: shell,
    getPlatform,
    isVisible: () => open,
    checkoutUsers: opts.checkoutUsers,
    recorderFor,
    onTotal: count => navigation.setCount('changes', count),
    onSelect: () => {
      showRepo(currentConv);
      if (open && navigation.getActive() === 'changes') void changesTab.refresh();
    },
    onRepoChanged: () => {
      void changesTab.refreshBranch();
      void changesTab.refresh({ loadSelected: open && navigation.getActive() === 'changes' });
      if (open && navigation.getActive() === 'graph') gitGraphTab.refresh();
    },
    onTerminal: path => terminalTab.setCwd(path),
  });

  /** Point Changes and Git Graph at the selected repo, or at the chat folder when there is only one. */
  function showRepo(conv: Conversation | null) {
    const target = repos.active() ?? repos.targets()[0];
    issuesTab.setConversation(conv, target?.originPath);
    gitGraphTab.render(conv && target ? { id: conv.id, cwd: target.path } : conv);
    const groupMembers = conv ? worktreeGroupMembersFor(conv, opts.getProject?.(conv) ?? null) : [];
    const worktree = target
      ? (target.mode === 'worktree' ? { path: target.path, base: target.baseHead, repo: target.originPath } : null)
      : conv?.worktree ?? null;
    changesTab.setWorktree(worktree, conv?.title ?? '', groupMembers);
    const base = target && (target.baseHead || (target.path === currentCwd ? conv?.chatBaseHead : '') || '');
    changesTab.setActivity(conv, target ? { key: target.id, base: base || '' } : undefined);
    if (target) changesTab.setCwd(target.path);
  }

  const changesTab = createChangesTab(navigation.getView('changes'), {
    getPlatform,
    dialogHost: shell,
    header: repos.header,
    onCountChange: count => {
      // With several repos the badge is their total, which the repo list reports.
      if (!repos.multiple() || !open) navigation.setCount('changes', count);
      repos.refreshSoon();
    },
    isVisible: () => open && navigation.getActive() === 'changes',
    capturePullRequestOrigin: conv => {
      const record = recorderFor(conv);
      const originPath = repos.active()?.originPath;
      return record && ((url, title) => record(url, title, originPath));
    },
  });
  const planTab = createPlanTab(navigation.getView('plan'));
  const tasksTab = createTasksTab(
    navigation.getView('tasks'), opts.revealTaskMessage ?? (() => {}), opts.getBackgroundWork ?? null,
    { survivesClose: () => Boolean((getPlatform() as HostPlatform | null)?.sessions), ...opts.taskControls },
  );
  const renderTasks = (conv: Conversation | null) => navigation.setCount('tasks', tasksTab.render(conv));
  const terminalTab = createTerminalTab(navigation.getView('terminal'), {
    getPlatform,
    loadXtermImpl: opts.loadXtermImpl,
    picker: repos.terminalPicker,
  });
  const terminalBtn = createUiButton({ variant: 'custom', className: 'topbar-panel-btn terminal-folder-btn' });
  terminalBtn.id = 'terminal-folder-button';
  terminalBtn.setAttribute('aria-haspopup', 'menu');
  terminalBtn.setAttribute('aria-expanded', 'false');
  terminalBtn.setAttribute('aria-controls', 'terminal-folder-menu');
  terminalBtn.appendChild(createIcon('terminal', { size: 16 }));
  const terminalMenu = createPopover(shell, { restoreFocusOnDismiss: true });
  terminalMenu.panel.id = 'terminal-folder-menu';
  terminalMenu.panel.setAttribute('aria-labelledby', terminalBtn.id);

  function translateTerminalButton() {
    terminalBtn.title = t('terminal.open');
    terminalBtn.setAttribute('aria-label', terminalBtn.title);
  }
  translateTerminalButton();

  function openTerminal(cwd: string) {
    const path = normalizeWorkFolder(cwd) || '~';
    terminalTab.setCwd(path);
    repos.showTerminal(path);
    navigation.select('terminal');
    if (!open) setOpen(true);
  }

  async function openInMacTerminal(cwd: string) {
    navigation.showFileError('');
    const platform = getPlatform();
    if (!platform) {
      setOpen(true);
      navigation.showFileError(t('terminal.mac_failed'));
      return;
    }
    try {
      await openMacTerminal(platform, cwd);
    } catch {
      setOpen(true);
      navigation.showFileError(t('terminal.mac_failed'));
    }
  }

  terminalBtn.addEventListener('click', () => {
    if (terminalMenu.isOpen(terminalBtn)) {
      terminalMenu.close(true);
      return;
    }
    const worktree = currentConv?.worktree;
    const mainFolder = worktree
      ? (opts.getOriginFolder?.(currentConv!) ?? worktree.repo)
      : currentCwd;
    const worktreeAvailable = Boolean(worktree?.path && !currentConv?.worktreeMissing);
    terminalMenu.openMenu({
      anchor: terminalBtn,
      items: [
        ...(repos.multiple() ? repos.targets().map(target => ({
          label: target.name,
          icon: target.mode === 'worktree' ? 'git-branch' as const : 'folder' as const,
          description: target.path,
          disabled: target.mode === 'worktree' && Boolean(currentConv?.worktreeMissing),
          onSelect: () => openTerminal(target.path),
        })) : [{
          label: t('terminal.main_folder'), icon: 'folder', description: mainFolder,
          onSelect: () => openTerminal(mainFolder),
        },
        {
          label: t('terminal.worktree'), icon: 'git-branch',
          description: worktreeAvailable && worktree ? worktree.path : t('terminal.worktree_unavailable'),
          disabled: !worktreeAvailable,
          onSelect: () => {
            if (worktree?.path && currentConv?.worktree?.path === worktree.path && !currentConv.worktreeMissing) {
              openTerminal(worktree.path);
            }
          },
        }]),
        { separator: true },
        {
          label: t('terminal.mac'), icon: 'terminal', description: currentCwd,
          disabled: !getPlatform() || getPlatform()?.kind === 'fake',
          onSelect: () => openInMacTerminal(currentCwd),
        },
      ],
    });
  });
  const artifactsTab = createArtifactsTab(navigation.getView('artifacts'), {
    getPlatform,
    getWorkspace: opts.getWorkspace,
    onOpenDocument: opts.onOpenDocument
      ? absPath => {
        const res = opts.onOpenDocument!(absPath);
        return res === 'denied' ? Promise.resolve('denied' as const) : res;
      }
      : undefined,
    onItemsChange: items => navigation.setArtifacts(items),
  });
  if (opts.devices) {
    const view = navigation.getView('devices');
    view.className = 'panel-tab-view';
    view.append(opts.devices.el);
  }
  const browserTab = createBrowserTab(navigation.getView('browser'), {
    getBrowser: () => getPlatform()?.browser ?? null,
    getAgentBrowser: () => ((getPlatform() as AgentBrowserPlatform | null)?.agentBrowser ?? null) as AgentBrowserApi | null,
    onTogglePanel: () => setOpen(!open, true),
    runBar: opts.browserRunBar,
    agentBar: opts.browserAgent?.bar,
    beforeOpen: opts.browserAgent?.beforeOpen,
    isAgentActive: opts.browserAgent?.isUsingBrowser,
    onPickElement: opts.onPickBrowserElement,
  });
  const memoryTab = opts.createMemoryTab?.(navigation.getView('memory'), {
    onCountChange: count => navigation.setCount('memory', count),
  }) ?? null;
  const appsTab = opts.createAppsTab?.(navigation.getView('apps'), {
    show() {
      if (!open) setOpen(true, true);
      navigation.select('apps');
    },
    onCountChange: count => navigation.setCount('apps', count),
  }) ?? null;
  const sideChatTab = createSideChatTab(navigation.getView('side'), {
    onClose: () => opts.onSideChatClose?.(),
    onSend: text => opts.onSideChatSend?.(text),
  });
  const gitGraphTab = createGitGraphTab(navigation.getView('graph'), { getPlatform, picker: repos.graphPicker });
  const issuesTab = createIssuesTab(navigation.getView('issues'), {
    getPlatform, onWorkOnIssue: opts.onWorkOnIssue, onAddIssue: opts.onAddIssue,
  });

  // Restore saved state
  const savedWidth = Number(readStorage(WIDTH_KEY));
  let width = Number.isFinite(savedWidth) && savedWidth >= MIN_PANEL_WIDTH
    ? clampPanelWidth(savedWidth)
    : clampPanelWidth(DEFAULT_PANEL_WIDTH);
  let open = false;

  function setShellClass(name: string, active: boolean) {
    const parts = shell.className.split(/\s+/).filter((c) => c && c !== name);
    if (active) parts.push(name);
    shell.className = parts.join(' ');
  }

  function applyWidth(next: number, persist = false) {
    width = clampPanelWidth(next);
    if (typeof shell.style.setProperty === 'function') {
      shell.style.setProperty('--panel-width', `${width}px`);
    } else {
      (shell.style as unknown as Record<string, string>)['--panel-width'] = `${width}px`;
    }
    resizer.setAttribute('aria-valuenow', String(width));
    if (persist) writeStorage(WIDTH_KEY, String(width));
  }

  let requestedChange = '';
  function notifyActiveTabVisibility() {
    const activeTab = open ? navigation.getActive() : null;
    if (activeTab === 'devices') opts.devices?.onShow();
    else opts.devices?.onHide();
    if (activeTab !== 'terminal') terminalTab.onHide();
    if (activeTab !== 'artifacts') artifactsTab.onHide();
    if (activeTab !== 'browser') browserTab.onHide();
    if (activeTab !== 'memory') memoryTab?.onHide();
    if (activeTab === 'changes') {
      changesTab.onShow(requestedChange);
      requestedChange = '';
    } else if (activeTab === 'plan') planTab.render(currentConv);
    else if (activeTab === 'graph') gitGraphTab.refresh();
    else if (activeTab === 'issues') issuesTab.onShow();
    else if (activeTab === 'terminal') terminalTab.onShow();
    else if (activeTab === 'artifacts') artifactsTab.onShow();
    else if (activeTab === 'browser') browserTab.onShow();
    else if (activeTab === 'memory') memoryTab?.onShow();
    else if (activeTab === 'apps') appsTab?.onShow();
    else if (activeTab === '') {
      void changesTab.refresh({ loadSelected: false });
      artifactsTab.onShow();
    }
  }

  window.addEventListener('focus', () => {
    if (open && navigation.getActive() === 'changes') void changesTab.refresh();
  });

  /** A choice the user made glides; switching chats restores the panel in place. */
  function setOpen(next: boolean, persist = true) {
    if (persist && Boolean(next) !== open) glideColumns(shell, () => applyOpen(next, persist));
    else applyOpen(next, persist);
  }

  function applyOpen(next: boolean, persist: boolean) {
    open = Boolean(next);
    if (!open) navigation.closeMenu();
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
    translateTerminalButton();
    terminalMenu.close(true);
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
  let pointerId: number | null = null;

  function setDragClasses(active: boolean) {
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
  let pendingX: number | null = null;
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

  function setConversation(conv: Conversation | null) {
    const switched = conv !== currentConv;
    const cwd = normalizeWorkFolder(conv?.cwd) || '~';
    const contextChanged = switched || cwd !== currentCwd;
    const idChanged = (conv?.id ?? '') !== tabConversationId;
    const restoreOpen = (!currentConv && !open) || draftView;
    const draftSent = !switched && draftView && conv?.messages.some(message => message.role === 'user');
    if (contextChanged && currentConv) saveConversationTabs(currentConv, currentCwd);
    currentConv = conv;
    currentCwd = cwd;
    if (switched) draftView = Boolean(conv && isEmptyDraft(conv));
    if (contextChanged) {
      terminalTab.onHide();
      terminalMenu.close();
      const free = Boolean(conv && isFreeChat(conv));
      terminalBtn.hidden = free;
      navigation.restoreTabs(conv ? readConversationTabs(conv, cwd) : {}, free);
      requestedChange = '';
    } else if (conv && idChanged) {
      saveConversationTabs(conv, cwd);
    }
    if (conv?.messages.length) draftView = false;
    tabConversationId = conv?.id ?? '';
    chatPullRequests?.setConversation(conv && isFreeChat(conv) ? null : conv);
    planTab.render(conv);
    const foldersChanged = repos.setConversation(conv, conv ? opts.getProject?.(conv) ?? null : null, cwd);

    renderTasks(conv);
    memoryTab?.setConversation(conv);
    appsTab?.onConversationChange();
    browserTab.setConversation(conv);
    showRepo(conv);

    if (contextChanged || idChanged || foldersChanged) {
      if (!repos.active()) changesTab.setCwd(repos.targets()[0]?.path ?? cwd);
      if (contextChanged) terminalTab.setCwd(cwd);
      artifactsTab.setConversation(conv, {
        refreshNow: !contextChanged && open && ['', 'artifacts'].includes(navigation.getActive()),
      });
      navigation.setFolder(cwd);
      const activeTab = navigation.getActive();
      if (!contextChanged && open && (activeTab === 'changes' || activeTab === '')) {
        void changesTab.refresh({ loadSelected: activeTab === 'changes' });
      }
    }
    if (contextChanged || draftSent) {
      if ((switched && draftView) || !conv) setOpen(false, false);
      else if (restoreOpen && (switched || !open)) setOpen(!(window.innerWidth <= 760) && readStorage(OPEN_KEY) === '1', false);
      else notifyActiveTabVisibility();
    }
  }

  function updateTurn({ conversation, stepsChanged, planChanged, artifactsChanged }: {
    conversation: Conversation;
    stepsChanged?: boolean;
    planChanged?: boolean;
    artifactsChanged?: boolean;
  }) {
    if (conversation !== currentConv) return;
    if (stepsChanged) renderTasks(conversation);
    if (planChanged) planTab.render(conversation);
    if (artifactsChanged) artifactsTab.setConversation(conversation, {
      refreshNow: open && ['', 'artifacts'].includes(navigation.getActive()),
    });
  }

  function onTurnDone(conv?: Conversation | null) {
    const completed = conv || currentConv;
    if (completed === currentConv) {
      planTab.render(currentConv);
      changesTab.onTurnDone({ loadSelected: open && navigation.getActive() === 'changes' });
      if (open && navigation.getActive() === 'graph') gitGraphTab.refresh();
    }
    void artifactsTab.onTurnDone(completed).catch(() => {});
    if (completed) chatPullRequests?.refreshNew(completed.id);
  }

  /** Documents go straight to their editor; the panel is only the fallback when that is not possible.
   * A refused permission counts as handled: the user already answered. */
  async function openedAsDocument(path: string): Promise<boolean> {
    if (!opts.onOpenDocument || !documentKindForPath(path)) return false;
    return Boolean(await Promise.resolve(opts.onOpenDocument(path)).catch(() => false));
  }

  /** Open one artifact: a document in its editor, anything else in the Artefak tab (used by links in the chat). */
  async function openArtifactPreview(path: string) {
    if (await openedAsDocument(path)) return true;
    if (!open) setOpen(true, true);
    navigation.select('artifacts');
    return artifactsTab.openPath(path);
  }

  /** Open the panel on the Artefak tab and preview a validated workspace file. */
  async function openWorkspaceArtifact(path: string) {
    if (await openedAsDocument(path)) return true;
    if (!open) setOpen(true, true);
    navigation.select('artifacts');
    return artifactsTab.openWorkspaceFile(path);
  }

  return {
    openArtifact: openArtifactPreview,
    openWorkspaceArtifact,
    openIssue(url: string) {
      const reference = parseGitHubLink(url, 'issues');
      if (!reference) return false;
      void issuesTab.openReference(reference);
      navigation.select('issues');
      if (!open) setOpen(true, true);
      return true;
    },
    pickIssue() {
      navigation.select('issues');
      if (!open) setOpen(true, true);
      issuesTab.pick();
    },
    openBrowser(url: string) {
      if (!open) setOpen(true, true);
      navigation.select('browser');
      browserTab.open(url);
    },
    showDevices() {
      navigation.select('devices');
      if (!open) setOpen(true, true);
    },
    showBrowser() {
      if (!open) setOpen(true, true);
      navigation.select('browser');
    },
    /** The Browser page of one chat, for an agent. */
    agentPage: (conv: object) => browserTab.agentPage(conv),
    /** Read-only Browser page metadata for one chat, or null if none is open. */
    browserPage: (conv: object) => browserTab.browserPage(conv),
    openChanges(path = '') {
      requestedChange = path;
      if (path) repos.selectForPath(path);
      navigation.select('changes');
      if (!open) setOpen(true, true);
    },
    el: panelEl,
    resizer,
    toggleBtn,
    terminalBtn,
    isOpen: () => open,
    setOpen,
    toggle: () => setOpen(!open, true),
    getTab: navigation.getActive,
    setTab: (id: string, persist = true) => navigation.select(id, { persist }),
    getWidth: () => width,
    /** Renders the chat's side chat (or null) in the Side chat tab. */
    renderSideChat: (chat: SideChatView | null) => sideChatTab.render(chat),
    /** Opens the panel on the Side chat tab, e.g. after `/btw`. */
    showSideChat() {
      if (!open) setOpen(true, true);
      navigation.select('side');
    },
    setWidth: (next: number) => applyWidth(next, true),
    setConversation,
    updateTurn,
    onTurnDone,
    refreshTheme: () => terminalTab.refreshTheme(),
    refreshChanges: () => changesTab.refresh(),
    appDock: appsTab?.dock ?? null,
    refreshMemory: () => memoryTab?.refresh(),
    reviewMemory(conversationId: string) {
      setOpen(true);
      navigation.select('memory');
      memoryTab?.review?.(conversationId);
    },
  };
}
