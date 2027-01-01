import { isFreeChat } from './ui/free-chat.js';
import { createUiButton } from './ui/primitives.js';
// StasiunAI entry point: platform detection, persistent store, shell rendering, and chat orchestration.

import { detectPlatform } from './startup.js';
import { createStorageBanner } from './ui/storage-banner.js';
import { runDailyBackup } from './core/store/open-app-store.js';
import { getLocale, setLocale, t } from './core/i18n/index.js';
import { readSavedLocale, saveLocale } from './ui/locale.js';
import { createQuotaStore, quotaLevel } from './core/quota.js';
import { canSend, createStore, isEmptyDraft, nextId, normalizePermission, selectedModel, type AgentId, type ChatMessage, type Conversation } from './ui/state.js';
import type { Platform } from './platform/contract.js';
import { runUiUpdate } from './ui/ui-update.js';
import { mountExtensions } from './ui/extensions.js';
import { createIcon } from './ui/icons.js';
import { loadAgentModels } from './ui/agents.js';
import { isCliMissingError } from './core/agents/cli-locate.js';
import { buildPromptWithAttachments, type PendingAttachment } from './ui/attachments.js';
import { createPersistence } from './ui/persist.js';
import { createChatTurns, ensureStoredConversation } from './ui/turns.js';
import { createAgentPrewarmer } from './ui/prewarm.js';
import { createTaskFeatures } from './ui/task-wiring.js';
import { sidebarConversationStatus } from './ui/task-panel.js';
import { createMemoryServices } from './ui/memory-services.js';
import { createMemoryTab } from './ui/panel-memory.js';
import { createOpeningScreen } from './ui/opening-screen.js';
import { createToaster, type ToastOptions, type ToastTone } from './ui/toast.js';
import { suggestAgent } from './core/limit-switch.js';
import { artifactPathForStep, getArtifactKind, normalizePath, readImageDataUrl } from './core/artifacts.js';
import { createAppAccess } from './ui/mcp-app/access.js';
import { createAppsTab } from './ui/panel-apps.js';
import { openLocalLink, openWebLink } from './ui/local-link.js';
import { isCredentialPath, resolveSafePath } from './core/workspace-editor.js';
import { openArtifact } from './ui/artifact-preview.js';
import { createPopoverMenu } from './ui/conv-menu.js';
import { createFolderPicker } from './ui/folder-picker.js';
import { createFilePicker } from './ui/file-picker.js';
import { openNotificationChat } from './ui/notification-click.js';
import { readRemoteArtifact } from './core/remote/artifact-transfer.js';
import { getTauriPreviousExit, listenForNotificationClicks, putTauriRemoteFile, setTauriLinkHandler, setTauriPreventSleep, setTauriQuitGuard, takeTauriRemoteUpload } from './platform/tauri.js';
import { pickedFiles } from './ui/picked-files.js';
import { createProjectDialog } from './ui/projects.js';
import { createMoveChatDialog } from './ui/move-chat-dialog.js';
import { createDeleteChatDialog } from './ui/delete-chat-dialog.js';
import { createDeleteProjectDialog } from './ui/delete-project-dialog.js';
import { createImageLightbox } from './ui/image-lightbox.js';
import { createSearchModal } from './ui/search-modal.js';
import { createSidebar } from './ui/sidebar.js';
import { createSidebarResize } from './ui/sidebar-resize.js';
import { createMessagesView } from './ui/messages.js';
import { evaluateScopeSupport } from './core/folder-scope.js';
import { createComposer } from './ui/composer.js';
import { openFolderScopeMenu } from './ui/folder-scope-menu.js';
import { describeModelQuota, openQuotaPopover } from './ui/quota-popover.js';
import { createContextMeter, formatCompactTokens } from './ui/context-meter.js';
import { modeSwitchTokens } from './ui/mode-switch.js';
import { createIssueChat } from './ui/issue-chat.js';
import { createAgentBrowserControls } from './ui/agent-browser.js';
import { createAgentDeviceControls } from './ui/agent-device.js';
import { androidContext } from './ui/android-settings.js';
import { createAndroidPanel } from './ui/android-panel.js';
import { createDevServerControls, serverFolder } from './ui/dev-server-controls.js';
import { createRightPanel } from './ui/right-panel.js';
import { createCodeEditorManager } from './ui/code-editor-manager.js';
import { createDocumentOpener } from './ui/documents/document-opener.js';
import { createAccessDialog } from './ui/editor-dialogs.js';
import { readImageFileBytes } from './core/documents/document-files.js';
import { createSideChats } from './ui/side-chat.js';
import { displayPath } from './ui/step-summary.js';
import { wireNarrowDrawers } from './ui/drawers.js';
import { bindCloseGuard, shouldConfirmBeforeUnload } from './ui/close-guard.js';
import { bindPreventSleep, bindQuitGuard, quitGuard } from './ui/quit-guard.js';
import {
  createPermissionBanner,
  createSettingsDialog,
} from './ui/gate.js';
import { createStorageHandlers } from './ui/storage-handlers.js';
import { createDiagnosticsHandlers } from './ui/diagnostics-handlers.js';
import { createRemoteController } from './ui/remote-controller.js';
import { bindRemoteConversationPublishing } from './ui/remote-conversation-publish.js';
import { createRemoteCommandHandler } from './ui/remote-command-handler.js';
import { hasMultipleFolders, runningChatsIn } from './ui/repo-targets.js';
import { applyModelChoice, parseModelChoice, remoteModelCatalogs, remoteProjects } from './ui/remote-model-choice.js';
import { inspectRepo } from './core/worktree.js';
import { createRemoteProjectGit } from './ui/remote-project-git.js';
import { runQueueAction, snapshotQueue } from './ui/remote-queue.js';
import { buildConversationSnapshot } from './core/remote/conversation-snapshot.js';
import { createRemoteClientDialog } from './ui/remote-client-dialog.js';
import { createRemotePeerRuntime } from './ui/remote-peer-runtime.js';
import type { ReconnectEvent } from './core/remote/background-service.js';
import type { RemoteHostProfile } from './core/remote/types.js';
import type { RemoteClientCredentials } from './core/remote/client.js';
import { APP_VERSION } from './core/app-version.js';
import { captureGlobalErrors } from './core/log/events.js';
import { appLog, errorFields } from './core/log/logger.js';
import { readRecentTurnContext } from './core/log/read.js';
import {
  applyCodeAppearance,
  loadCodeFonts,
  readCodeAppearance,
  writeCodeAppearance,
  type CodeAppearance,
} from './ui/code-appearance.js';

const root = document.getElementById('app');
const store = createStore();

let activePlatform: Platform | null = null;
let platformError = '';
let rightPanel: ReturnType<typeof createRightPanel> | null = null;
let codeEditor: ReturnType<typeof createCodeEditorManager> | null = null;
/** Code palette, font size, line height and ligatures. Stored apart from the app theme. */
let codeAppearance: CodeAppearance = readCodeAppearance();
/** Home folder, resolved once the platform is active; needed to resolve artifact paths in steps. */
let homeDir = '';
let toaster: ReturnType<typeof createToaster> | null = null;
let openRemoteSettings: (() => void) | null = null;
let openDiagnostics: (() => void) | null = null;
let openRemoteClientDialog: (() => void) | null = null;
let openRemotePeerManageDialog: ((host: RemoteHostProfile) => void) | null = null;
let openRemoteSideChat: ((prompt: string) => void) | null = null;
let refreshRemoteUi: (() => void) | null = null;
let handleRemoteHostSwitched: ((host: RemoteHostProfile) => void) | null = null;
let remoteCommands: ReturnType<typeof createRemoteCommandHandler> | null = null;

const remoteProjectGit = createRemoteProjectGit({
  async inspect(path) {
    return activePlatform && canSend(store.state) ? inspectRepo(activePlatform, path) : null;
  },
  onChange: () => store.notify(),
});

/** Phones offer a worktree only for Git projects, so look the projects up while Remote is in use. */
function refreshRemoteProjectGit() {
  const { enabled, used } = remoteController.getState();
  if ((!enabled && !used) || !activePlatform || !canSend(store.state)) return;
  void remoteProjectGit.refresh(store.state.projects.filter(project => !project.archived).map(project => project.path));
}

function buildRemoteConversation(conv: Conversation) {
  return buildConversationSnapshot(conv, remoteCommands?.limitFor(conv.id), snapshotQueue(conv, tasks.queue));
}

function buildLocalWorkspaceSnapshot() {
  const cliStatus: Record<string, { installed: boolean; version?: string | null }> = {};
  for (const agent of ['claude', 'codex', 'agy'] as const) {
    const missing = store.state.missingClis[agent];
    const hasModels = store.state.modelsByAgent[agent].length > 0;
    const defaultModel = store.state.defaultModels[agent] || null;
    cliStatus[agent] = {
      installed: !missing && (hasModels || Boolean(defaultModel)),
      version: defaultModel,
    };
  }
  return {
    projects: remoteProjects(store.state, remoteProjectGit.label),
    conversations: store.state.conversations
      .filter(c => !c.archived && !c.deleting && !isEmptyDraft(c))
      .map(c => {
        const status = remoteConversationStatus?.(c);
        return {
          id: c.id, title: c.title, projectId: c.projectId, updatedAt: c.updatedAt,
          pinned: c.pinned, running: c.running, agent: c.activeAgent,
          ...(status ? { status: { label: status.label, tone: status.tone } } : {}),
        };
      }),
    cliStatus,
    settings: {
      defaultAgent: store.state.globalDefaults?.agent ?? 'claude',
      defaultCwd: homeDir || '~',
      hostName: remoteController.getState().hostName,
      defaultPermission: normalizePermission(store.state.globalDefaults?.permission),
      manageChats: true as const,
      ...(remoteController.isTauriSingleHost() ? { fileTransfers: true as const } : {}),
      ...(store.state.globalDefaults?.model ? { defaultModel: store.state.globalDefaults.model } : {}),
      ...(store.state.globalDefaults?.effort ? { defaultEffort: store.state.globalDefaults.effort } : {}),
    },
    models: remoteModelCatalogs(store.state),
    quota: quota.getSnapshot(),
  };
}

function syncRemoteCheckpoints() {
  if (!store.state.storageReady) return;
  const state = remoteController.getState();
  if (!state.enabled && !state.used) return;
  const running = store.state.conversations
    .filter(conv => conv.running)
    .map(conv => {
      const assistant = [...conv.messages].reverse().find(msg => msg.role === 'assistant');
      const assistantMessageId = assistant?.id ?? 'active';
      const lastSeq = Array.isArray(assistant?.steps) ? assistant.steps.length : 0;
      return {
        turnId: `${conv.id}:${assistantMessageId}`,
        conversationId: conv.id,
        assistantMessageId,
        agent: conv.activeAgent,
        lastSeq,
        status: 'running' as const,
      };
    });
  void remoteController.syncRunningTurns(running).catch(() => {});

  const events: Array<ReconnectEvent & Record<string, unknown>> = [];
  for (const conv of store.state.conversations) {
    const assistant = [...conv.messages].reverse().find(msg => msg.role === 'assistant');
    if (!assistant) continue;
    const turnId = `${conv.id}:${assistant.id}`;
    const steps = Array.isArray(assistant.steps) ? assistant.steps : [];
    const startIdx = Math.max(0, steps.length - 40);
    for (let i = startIdx; i < steps.length; i += 1) {
      events.push({
        turnId,
        seq: i,
        eventId: steps[i]?.id ?? `${turnId}:${i}`,
        type: 'step',
        conversationId: conv.id,
        status: steps[i]?.state ?? 'running',
        label: steps[i]?.title ?? '',
      });
    }
    if (!conv.running && assistant.status === 'done') {
      events.push({
        turnId,
        seq: steps.length,
        eventId: `${turnId}:done`,
        type: 'done',
        conversationId: conv.id,
        label: 'Selesai',
      });
    }
  }
  void remoteController.publishRemoteEvents(events).catch(() => {});
}

let remoteConversationStatus: ((conv: Conversation) => { label: string; tone: string } | null) | null = null;

const remoteController = createRemoteController({
  onChanged: () => refreshRemoteUi?.(),
  onError: (message) => showToast(message, { tone: 'error' }),
  onOpenSettings: () => openRemoteSettings?.(),
  onConnectPeer: () => openRemoteClientDialog?.(),
  onEditPeer: (host) => openRemotePeerManageDialog?.(host),
  onOpenSideChat: (prompt) => openRemoteSideChat?.(prompt),
  onRemoteCommand: (deviceId, command) => remoteCommands?.handle(deviceId, command) ?? Promise.resolve(),
  onInterruptedTurns: (turns) => {
    if (turns.length) {
      showToast(`${turns.length} pekerjaan sebelumnya terputus karena komputer dimulai ulang.`, { tone: 'warning' });
    }
  },
  onHostSwitched: (host, workspace) => {
    handleRemoteHostSwitched?.(host);
    if (host.isLocal) {
      showToast(`Kembali ke komputer lokal: ${host.name}`, { tone: 'info' });
    } else {
      showToast(`Beralih ke komputer: ${host.name} (${workspace.conversations.length} chat). Data lokal tidak diubah.`, { tone: 'info' });
    }
  },
});

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return '';
}

function isToastTone(value: unknown): value is ToastTone {
  return value === 'info' || value === 'success' || value === 'warning' || value === 'error';
}

function isMemoryAction(value: unknown): value is NonNullable<ChatMessage['memoryAction']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const validAction = record.action === 'add' || record.action === 'edit' || record.action === 'remove';
  const validScope = record.scope === 'session' || record.scope === 'project' || record.scope === 'global';
  const validStatus = typeof record.status === 'string' && record.status !== '';
  const optionalStrings = ['target', 'previous', 'text', 'projectId']
    .every(key => record[key] === undefined || typeof record[key] === 'string');
  return validAction && validScope && validStatus && optionalStrings;
}

function showToast(message: string, options?: Omit<ToastOptions, 'tone'> & { tone?: string }) {
  if (!toaster) return;
  if (!options) { toaster.show(message); return; }
  const { tone, ...rest } = options;
  toaster.show(message, isToastTone(tone) ? { ...rest, tone } : rest);
}
const quota = createQuotaStore(() => (canSend(store.state) ? activePlatform : null));
const persistence = createPersistence({
  store,
  hasQueuedWork: (id: string): boolean => tasks.queue.hasConversation(id),
  onAlignModel: alignModel,
  ensureModelsLoaded,
  onStorageReady: repo => tasks.onStorageReady(repo),
  onConversationLoaded: conv => tasks.onConversationLoaded(conv),
  onConversationMoved: conv => {
    tasks.queue.retargetInterrupted(conv);
    refreshWorkdirPanels(conv);
  },
  onArchiveConversation: conv => tasks.worktrees.cleanupArchived(conv) as Promise<unknown>,
});
const memory = createMemoryServices({
  getPlatform: () => (canSend(store.state) ? activePlatform : null),
  getRepo: () => persistence.getRepo(),
  isDemo: () => store.state.platformMode === 'demo',
});
function androidProject(conv: Conversation) {
  const folder = serverFolder(conv, homeDir);
  return folder && (store.state.projects.find(p => p.id === conv.projectId)?.path || folder);
}

let refreshBrowserSidebar: (() => void) | null = null;
const agentBrowser = createAgentBrowserControls<Conversation>({
  getPlatform: () => (canSend(store.state) ? activePlatform : null),
  getPanel: () => rightPanel,
  getActiveConversation: () => store.getActiveConversation(),
  toast: showToast,
  onActivityChange: () => refreshBrowserSidebar?.(),
});
const agentDevice = createAgentDeviceControls<Conversation>({
  getPlatform: () => (canSend(store.state) ? activePlatform : null),
  getActiveConversation: () => store.getActiveConversation(),
  folder: conv => serverFolder(conv, homeDir),
  project: androidProject,
  toast: showToast,
});
const turns = createChatTurns({
  store,
  prepareContext: async input => {
    const result = await memory.prepareContext({ ...input, fromAgent: input.fromAgent ?? undefined });
    return { ...result, handoff: result.handoff ?? undefined };
  },
  prepareMemoryAction: (conv, request) => memory.prepareMemoryAction(conv, request),
  getPlatform: () => activePlatform,
  getChats: persistence.getChatsService,
  getExtensionRepo: () => persistence.getRepo(),
  ensureModelsLoaded,
  alignModel,
  onRunningChange: syncDockBadge,
  onLimit: (event) => quota.recordLimit(event),
  getPermissionEnv: () => ({ platformKind: activePlatform?.kind, accessState: store.state.accessState }),
  onTurnSettled: (conv, agent, message, info) => {
    if (store.state.storageReady) void persistence.refreshConversations();
    syncRemoteCheckpoints();
    if (agent === 'codex' || agent === 'agy') void quota.refresh(agent);
    if (message) {
      rightPanel?.onTurnDone(conv);
      void codeEditor?.onTurnDone(conv);
    }
    tasks.onTurnSettled(conv, message, info);
  },
  onInputRead: (conv, id) => tasks.queue.onInputRead(conv, id),
  onBackgroundSettled: (conv, step) => tasks.notifyBackgroundSettled(conv, step),
  notify: showToast,
  onApprovalRequested: (conv, request) => tasks.notifyApproval(conv, request),
  deviceContext: conv => androidContext(androidProject(conv)),
  attachBrowser: conv => agentBrowser.attach(conv),
  attachDevice: conv => agentDevice.attach(conv),
});
/** Set once the shell is mounted, because the folder picker and chat selector live there. */
let openChatFolderPicker: ((conv: Conversation, currentCwd: string) => void) | null = null;
let openChatById: ((id: string) => void) | null = null;
/** Terminal, Git, and editor follow the open chat's folder; other chats leave them alone. */
function refreshWorkdirPanels(conv: Conversation): void {
  if (conv !== store.getActiveConversation()) return;
  rightPanel?.setConversation(conv);
  codeEditor?.setConversation(conv);
}
const tasks = createTaskFeatures({
  store, getTurns: () => turns, persistence, quota,
  getPlatform: () => (canSend(store.state) ? activePlatform : null),
  compactChat: conv => compactChat(conv),
  onWorkdirChange: refreshWorkdirPanels,
  onChooseFolder: (conv, currentCwd) => {
    if (!conv.worktreeMissing) openChatFolderPicker?.(conv, currentCwd);
  },
  onSelectConversation: id => openChatById?.(id),
});
const prewarmer = createAgentPrewarmer({
  store,
  getPlatform: () => (canSend(store.state) ? activePlatform : null),
});
store.subscribe(() => prewarmer.schedule());
quota.onChange(() => void tasks.queue.pump());

/** Compact the chat's active session. Resolves true when the next turn starts from the summary, null when skipped. */
async function compactChat(conv: Conversation, options?: Parameters<typeof memory.compactConversation>[1]) {
  if (!conv || conv.running || !conv.persisted) return null;
  const toAgent = conv.activeAgent;
  try {
    const result = await memory.compactConversation(conv, options);
    if (!result) return null;
    conv.messages.push({
      id: nextId('div'),
      role: 'divider',
      kind: 'compact',
      toAgent,
      createdAt: Date.now(),
      summary: result.summary,
    });
    toaster?.show('Konteks dipadatkan. Giliran berikutnya dimulai dengan sesi baru yang lebih ringkas.');
    store.notify();
    return true;
  } catch (error) {
    toaster?.show(options?.signal?.aborted ? 'Pemadatan dibatalkan. Sesi lama tetap tersedia.' : errorMessage(error) || 'Gagal memadatkan konteks.');
    return false;
  }
}

/** Resolve the home folder once file access exists (desktop must not touch fs before permission is granted). */
function loadHomeDir() {
  if (homeDir || !activePlatform) return;
  void Promise.resolve(activePlatform.fs?.home?.())
    .then(home => { if (home) { homeDir = home; store.notify(); } })
    .catch(() => {});
}

/** Apply theme attribute to document root. */
function applyTheme(theme: '' | 'light' | 'dark') {
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.setAttribute('data-theme', theme);
  } else {
    document.documentElement.removeAttribute('data-theme');
  }
}

/**
 * Update macOS dock badge with number of active agent runs.
 */
function syncDockBadge() {
  const count = store.countRunning();
  activePlatform?.app?.setBadge?.(count > 0 ? String(count) : '').catch(() => {});
  syncRemoteCheckpoints();
}

const pendingModels = new Map<AgentId, Promise<void>>();

/**
 * Ensure models are loaded for an agent and pick a valid default model & effort.
 * In desktop mode prior to permission grant, avoid invoking CLI-backed model discovery.
 */
function ensureModelsLoaded(agent: AgentId, { refresh = false }: { refresh?: boolean } = {}) {
  const { state } = store;
  if (!activePlatform || !canSend(state) || (!refresh && state.modelsByAgent[agent].length)) return Promise.resolve();
  const existing = pendingModels.get(agent);
  if (existing) return existing;
  state.loadingModels[agent] = true;
  const loading = Promise.resolve().then(() => loadModels(agent, refresh)).finally(() => {
    pendingModels.delete(agent);
    state.loadingModels[agent] = false;
    store.notify();
  });
  pendingModels.set(agent, loading);
  store.notify();
  return loading;
}

async function loadModels(agent: AgentId, refresh: boolean) {
  const { state } = store;
  if (!activePlatform) return;
  try {
    const { models, defaultModel } = await loadAgentModels(activePlatform, agent, state.platformMode === 'demo', { refresh });
    state.modelsByAgent[agent] = models;
    state.defaultModels[agent] = defaultModel;
    state.modelErrors[agent] = false;
    state.missingClis[agent] = false;
    for (const conv of state.conversations) {
      if (conv.activeAgent === agent) alignModel(conv);
    }
  } catch (error) {
    state.missingClis[agent] = isCliMissingError(error);
    state.modelErrors[agent] = true;
  }
}

function alignModel(conv: Conversation) {
  if (!store.state.modelsByAgent[conv.activeAgent].length) return;
  conv.activeModel = selectedModel(store.state, conv)?.id ?? store.state.defaultModels[conv.activeAgent];
  const chosen = selectedModel(store.state, conv);
  if (chosen?.efforts.length && !chosen.efforts.includes(conv.activeEffort)) {
    conv.activeEffort = chosen.efforts.includes('medium') ? 'medium' : chosen.efforts[0];
  }
}

/**
 * Request desktop permission from a user gesture and reload models when granted.
 */
async function handleRequestAccess() {
  if (!activePlatform) return;
  const next = await activePlatform.requestAccess();
  store.state.accessState = next;
  if (next === 'granted') {
    void appLog.attach(activePlatform);
    await persistence.init(activePlatform);
    if (!store.state.storageError) { quota.start(); loadHomeDir(); }
  } else store.notify();
}

/**
 * Mount the full chat workspace shell immediately (before awaiting desktop capability).
 */
function mountChatShell() {
  if (!root) return null;

  const shell = document.createElement('div');
  shell.className = 'app-shell';

  const sidebarEl = document.createElement('aside');
  const mainEl = document.createElement('main');
  mainEl.className = 'chat-main';

  const topbar = document.createElement('header');
  topbar.className = 'chat-topbar';
  // Same areas as app-region in layout.css: the title drags and zooms the window, the right side does not.
  topbar.setAttribute('data-tauri-drag-region', 'deep');
  const topbarLeft = document.createElement('div');
  topbarLeft.className = 'chat-topbar-left';
  // The topbar copy stays available when the sidebar is hidden or reduced to an icon rail.
  const sidebarToggleBtn = createUiButton({ variant: 'custom', className: 'sidebar-toggle-btn' });
  sidebarToggleBtn.appendChild(createIcon('panel-left', { size: 16 }));
  const topbarSidebarBtn = createUiButton({ variant: 'custom', className: 'topbar-sidebar-btn' });
  topbarSidebarBtn.title = 'Tampilkan sidebar (⌘B)';
  topbarSidebarBtn.setAttribute('aria-label', 'Tampilkan sidebar');
  topbarSidebarBtn.appendChild(createIcon('panel-left', { size: 16 }));
  const topbarTitle = document.createElement('div');
  topbarTitle.className = 'chat-topbar-title';
  topbarLeft.append(topbarSidebarBtn, topbarTitle);
  const topbarRight = document.createElement('div');
  topbarRight.className = 'chat-topbar-right';
  topbarRight.setAttribute('data-tauri-drag-region', 'false');
  const topbarSession = document.createElement('div');
  topbarSession.className = 'chat-topbar-session';
  const topbarContext = document.createElement('div');
  topbarContext.className = 'chat-topbar-context';
  const appAccess = createAppAccess({
    scope() {
      const repo = persistence.getRepo();
      const conv = store.getActiveConversation();
      if (!activePlatform || !repo || !homeDir || conv?.remote) return null;
      const { projectRoot, cwd } = artifactScope(homeDir);
      return { platform: activePlatform, repo, folder: projectRoot || normalizePath(cwd, homeDir), chatId: conv?.id ?? '' };
    },
    preset: () => store.getActiveConversation()?.activePermission ?? '',
    openLink: href => openWebLink(href, {
      openInPanel: url => rightPanel?.openBrowser(url),
      openOutside: url => { window.open(url, '_blank', 'noopener'); },
    }),
    dock: () => rightPanel?.appDock ?? null,
  });
  const devices = createAndroidPanel({
    agentBar: agentDevice.bar,
    getPlatform: () => canSend(store.state) ? activePlatform : null,
    folder: () => serverFolder(store.getActiveConversation(), homeDir),
    project: () => androidProject(store.getActiveConversation()),
    chat: store.getActiveConversation,
    show: () => rightPanel?.showDevices(),
    run: () => devServers.runExpo(),
    attach: async file => {
      await composer.handleFiles([file], store.getActiveConversation());
      if (window.innerWidth <= 760) rightPanel?.setOpen(false);
    },
    draft: text => {
      const filled = composer.editText(text, { keepDraft: true });
      if (filled && window.innerWidth <= 760) rightPanel?.setOpen(false);
      return filled;
    },
    toast: showToast,
  });
  const devServers = createDevServerControls({
    openExpo: port => void devices.openExpo(port),
    host: shell,
    getPlatform: () => (canSend(store.state) ? activePlatform : null),
    getFolder: () => serverFolder(store.getActiveConversation(), homeDir),
    openMenu: menuOpts => popoverMenu.openMenu(menuOpts),
    toast: showToast,
    openBrowser: url => rightPanel?.openBrowser(url),
    getPageErrors: async () => {
      const conv = store.getActiveConversation();
      return conv ? agentBrowser.pageErrors(conv) : null;
    },
    fillDraft: text => {
      const filled = composer.editText(text, { keepDraft: true });
      // On a narrow window the panel covers the composer, so the draft would stay out of sight.
      if (filled && window.innerWidth <= 760) rightPanel?.setOpen(false);
      return filled;
    },
  });
  rightPanel = createRightPanel({
    shell,
    devices,
    browserRunBar: devServers.bar,
    browserAgent: agentBrowser,
    onPickBrowserElement: text => {
      const filled = composer.editText(text, { keepDraft: true });
      if (filled && window.innerWidth <= 760) rightPanel?.setOpen(false);
    },
    getPlatform: () => (canSend(store.state) ? activePlatform : null),
    getWorkspace: persistence.getWorkspace,
    getPullRequestStore: persistence.getRepo,
    async persistPullRequestChat(conv) {
      const chats = persistence.getChatsService();
      if (!chats) throw new Error('Penyimpanan chat belum siap.');
      await ensureStoredConversation(store, chats, conv);
    },
    getOriginFolder: conv => tasks.worktrees.originPath(conv),
    getProject: conv => (conv.projectId ? store.state.projects.find(p => p.id === conv.projectId) ?? null : null),
    checkoutUsers: path => runningChatsIn(path, store.state.conversations, store.state.projects),
    getBackgroundWork: () => store.backgroundWork,
    taskControls: { stopTurn: (conv, message) => {
      if (conv.running && message.status === 'streaming' && conv.messages.includes(message)) turns.stop(conv);
    } },
    revealTaskMessage: (id, stepId) => messagesView.revealMessage(id, stepId),
    onSideChatClose: () => sideChats.close(store.getActiveConversation()?.id),
    onSideChatSend: text => {
      const conv = store.getActiveConversation();
      if (conv) sideChats.ask(conv, `/btw ${text}`);
    },
    onWorkOnIssue: createIssueChat({
      store, createNewChat: persistence.createNewChat,
      editText: (text, options) => composer.editText(text, options),
      toast: showToast,
    }),
    onAddIssue: issue => composer.addIssue(issue),
    onOpenDocument: absPath => documentOpener.open(absPath),
    createMemoryTab: (view, deps) => createMemoryTab(view, {
      ...deps, memory, getHome: () => homeDir || '~', toast: showToast,
    }),
    createAppsTab: (view, deps) => createAppsTab(view, { ...deps, ...appAccess.tab }),
  });
  // Artefak and chat links → document editor. Folders outside the chat are opened only with permission.
  const documentOpener = createDocumentOpener({
    getPlatform: () => (canSend(store.state) ? activePlatform : null),
    getConversation: () => store.getActiveConversation(),
    openFile: async (relPath, cwd) => (codeEditor ? codeEditor.openFile(relPath, cwd) : false),
    askAccess: createAccessDialog(shell),
  });
  codeEditor = createCodeEditorManager({
    shell,
    isGrantedFolder: documentOpener.isGranted,
    getPlatform: () => (canSend(store.state) ? activePlatform : null),
    openMenu: menuOpts => popoverMenu.open(menuOpts),
    toast: showToast,
    onFilesChanged: () => rightPanel?.refreshChanges(),
    onOpenInArtifacts: path => rightPanel?.openWorkspaceArtifact(path),
    // Document editors replace pictures with an image picked through the in-app browser.
    pickImage: cwd => new Promise(resolve => {
      const platform = canSend(store.state) ? activePlatform : null;
      if (!platform?.fs?.list) { resolve(null); return; }
      let settled = false;
      const done = (val: Awaited<ReturnType<typeof readImageFileBytes>> | null) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      void filePicker.open({
        initialPath: cwd || '~',
        async onPick(paths) {
          try { done(paths[0] ? await readImageFileBytes(platform, paths[0]) : null); }
          catch (err) { toaster?.show(errorMessage(err) || 'Gambar gagal dibaca.', { tone: 'error' }); done(null); }
        },
        onClose: () => done(null),
      });
    }),
  });
  topbarRight.append(devServers.indicator, devices.shortcut, topbarSession, topbarContext, codeEditor.toggleBtn, rightPanel.terminalBtn, rightPanel.toggleBtn);
  topbar.append(topbarLeft, topbarRight);

  const sidebarResize = createSidebarResize({ shell, toggleBtn: sidebarToggleBtn, topbarToggleBtn: topbarSidebarBtn });
  sidebarToggleBtn.addEventListener('click', () => sidebarResize.toggleCollapsed());
  topbarSidebarBtn.addEventListener('click', () => sidebarResize.toggleCollapsed());

  const permBannerEl = document.createElement('div');
  const platformStatus = document.createElement('p');
  platformStatus.className = 'permission-banner';
  platformStatus.setAttribute('role', 'status');
  const storageBanner = createStorageBanner(shell, persistence, turns.saveRetries, () => activePlatform, () => {
    if (!store.state.storageReady) return;
    quota.start();
    loadHomeDir();
    if (activePlatform) startDailyBackup(activePlatform);
  });
  const storageStatus = storageBanner.el;
  const messagesEl = document.createElement('section');
  const composerEl = document.createElement('footer');

  // Banners float over the top of the chat instead of taking layout space, so showing or
  // hiding one never moves what the reader is looking at.
  const bannerLayer = document.createElement('div');
  bannerLayer.className = 'banner-layer';
  bannerLayer.append(platformStatus, permBannerEl, storageStatus);
  mainEl.append(topbar, bannerLayer, messagesEl, composerEl);
  shell.append(sidebarEl, sidebarResize.resizer, mainEl, rightPanel.resizer, rightPanel.el);
  wireNarrowDrawers({ shell, sidebar: sidebarResize, panel: rightPanel });
  const opening = createOpeningScreen(shell, {
    // Periksa lagi reloads every agent, so a CLI installed while the app runs is found without a restart.
    recheck: () => Promise.all((['claude', 'codex', 'agy'] as const).map(agent => ensureModelsLoaded(agent, { refresh: true }))),
  });
  root.replaceChildren(shell);

  const popoverMenu = createPopoverMenu(shell);
  let activeQuotaPopover: { refresh: () => void } | null = null;
  function showQuotaPopover(anchor: HTMLElement) {
    activeQuotaPopover = openQuotaPopover(popoverMenu, {
      anchor,
      getSnapshot: quota.getSnapshot,
      onRefresh: () => void quota.refreshAll({ force: true }),
    });
  }
  quota.onChange(() => {
    activeQuotaPopover?.refresh();
    store.notify({ scope: 'quota' });
  });
  /** Why the chat's working folder cannot change now, or '' when it can. */
  function folderChangeBlock(conv: Conversation) {
    if (conv.worktree) return 'Chat ini bekerja di worktree. Hapus worktree dari menu worktree dulu untuk memilih folder lain.';
    if (conv.running || tasks.queue.queued(conv.id).length || store.backgroundWork.hasConversation(conv.id)) {
      return 'Tunggu tugas chat ini selesai sebelum memilih folder lain.';
    }
    return '';
  }

  /**
   * Point the chat at another folder. Its CLI sessions belong to the old folder, so they end here and the
   * next turn starts fresh in the new one. The change is refused while the chat has work in the old folder.
   */
  async function changeChatFolder(conv: Conversation, chosen: string) {
    if (!chosen) return;
    if (chosen === conv.cwd) {
      const locations = await persistence.getRepo()?.getEffectiveChatLocations(conv.id);
      if (!locations?.some(location => location.detached)) return;
    }
    const blocked = folderChangeBlock(conv);
    if (blocked) {
      toaster?.show(blocked, { tone: 'warning' });
      return;
    }
    if (conv.persisted) {
      try {
        await persistence.getRepo()?.endAgentSessions?.(conv.id, ['claude', 'codex', 'agy']);
      } catch {
        toaster?.show('Gagal memindahkan folder chat. Coba lagi.', { tone: 'error' });
        return;
      }
    }
    // Work may have started while the sessions were ending; the folder then stays where it is.
    const late = folderChangeBlock(conv);
    if (late) {
      toaster?.show(late, { tone: 'warning' });
      return;
    }
    try {
      await persistence.setConversationFolder(conv.id, chosen);
    } catch {
      toaster?.show('Gagal menyimpan folder chat. Coba lagi.', { tone: 'error' });
      return;
    }
    for (const agent of Object.keys(conv.sessions ?? {}) as AgentId[]) delete conv.sessions[agent];
    delete conv.freeChatId;
    conv.cwd = chosen;
    store.notify();
  }

  const folderPicker = createFolderPicker(shell, {
    getPlatform: () => activePlatform,
    canCreateFolder: () => canSend(store.state) && store.state.platformMode !== 'demo',
  });
  openChatFolderPicker = (conv, currentCwd) => {
    void folderPicker.open({
      initialPath: currentCwd || '~',
      onSelect(chosen) { void changeChatFolder(conv, chosen); },
    });
  };
  const filePicker = createFilePicker(shell, {
    getPlatform: () => activePlatform,
  });
  function selectChat(id: string) {
    // Selecting the current chat does not change the conversation identity.
    syncExtensions.close();
    void persistence.openConversation(id);
  }
  openChatById = selectChat;
  const searchModal = createSearchModal(shell, {
    getState: () => store.state,
    searchStored: persistence.searchConversations,
    onSelectConversation: selectChat,
  });
  let moveChatDialog: ReturnType<typeof createMoveChatDialog> | null = null;
  /** Menu, drag and composer confirm the destination in the same dialog. */
  function openMoveChat(id: string, projectId?: string | null) {
    moveChatDialog ??= createMoveChatDialog(shell, {
      getConversation: convId => store.state.conversations.find(conv => conv.id === convId && !conv.archived),
      getProjects: () => store.state.projects,
      preview: persistence.previewMove,
      move: (convId, target, options) => persistence.moveConversation(convId, target, { ...options, propagate: true }),
      pickFolder: (initialPath, onSelect) => void folderPicker.open({ initialPath, onSelect }),
      onMoved: (_conv, destination) => showToast(`Chat dipindahkan ke ${destination}.`, { tone: 'success' }),
    });
    moveChatDialog.open(id, projectId);
  }
  const deleteChatDialog = createDeleteChatDialog(shell, {
    async onConfirm(id) {
      const pending = await persistence.deleteConversation(id, conversationId => memory.cancelExtraction(conversationId));
      toaster?.show('Percakapan dihapus dari StasiunAI.', {
        actionLabel: 'Tinjau memori terkait', onAction: () => rightPanel?.reviewMemory(id),
      });
      return pending;
    },
    onRetryCleanup: persistence.retryCleanup,
  });
  const imageLightbox = createImageLightbox(shell, {
    onOpenPanel: path => void rightPanel?.openArtifact(path).catch(() => {}),
  });
  const deleteProjectDialog = createDeleteProjectDialog(shell, { onConfirm: persistence.deleteProject });
  const projectDialog = createProjectDialog(shell, {
    getModelsByAgent: () => store.state.modelsByAgent,
    onBrowseFolder(currentPath, onPicked) {
      void folderPicker.open({ initialPath: currentPath || '~', onSelect: onPicked });
    },
    onCreate: persistence.createProject,
    folders: persistence.projectFolders,
    onUpdate: (id, { path: _path, additionalFolders: _folders, ...settings }) => persistence.updateProject(id, settings),
    onDelete: persistence.deleteProject,
  });
  const settingsDialog = createSettingsDialog(shell, {
    getTheme: () => store.state.theme,
    onSetTheme(next) {
      const theme = next === 'light' || next === 'dark' ? next : '';
      store.setTheme(theme);
      applyTheme(theme);
      rightPanel?.refreshTheme();
      codeEditor?.refreshTheme();
    },
    getCodeAppearance: () => codeAppearance,
    onSetCodeAppearance(patch) {
      codeAppearance = writeCodeAppearance({ ...codeAppearance, ...patch });
      applyCodeAppearance(document.documentElement, codeAppearance);
      rightPanel?.refreshTheme();
      codeEditor?.refreshTheme();
    },
    getLocale,
    onSetLocale(next) {
      if (!setLocale(next)) return;
      saveLocale(next);
      document.documentElement.lang = next;
      store.notify();
    },
    getModelsByAgent: () => store.state.modelsByAgent,
    onSaveDefaults: persistence.saveGlobalDefaults,
    getExtractMode: () => memory.getExtractMode(),
    onSetExtractMode: mode => memory.setExtractMode(mode),
    storage: createStorageHandlers(() => activePlatform, persistence),
    remote: remoteController.settingsHandlers,
    diagnostics: createDiagnosticsHandlers(() => activePlatform),
    context: {
      async readLog() {
        await appLog.flush();
        return activePlatform ? readRecentTurnContext(activePlatform) : [];
      },
    },
  });
  openDiagnostics = () => settingsDialog.open({
    storageReady: store.state.storageReady,
    defaults: store.state.globalDefaults,
    tab: 'diagnostics',
  });
  openRemoteSettings = () => {
    void remoteController.refreshPendingPairing().catch(() => {});
    settingsDialog.open({
      storageReady: store.state.storageReady,
      defaults: store.state.globalDefaults,
      tab: 'remote',
    });
  };
  const remotePeerRuntime = createRemotePeerRuntime({
    messagesEl,
    composerEl,
    getWorkspace: (hostId) => {
      const active = remoteController.getActiveHost();
      if (active.id === hostId) return remoteController.getActiveHostWorkspace();
      return {
        projects: [],
        conversations: [],
        cliStatus: {},
        settings: { defaultAgent: 'claude', defaultCwd: '~', hostName: active.name },
      };
    },
    setWorkspace: (hostId, workspace) => remoteController.setPeerWorkspace(hostId, workspace),
    setHostStatus: (hostId, status) => remoteController.setPeerHostStatus(hostId, status),
    switchToLocal: () => remoteController.switchToLocalHost(),
    openPinDialog: (host, creds: RemoteClientCredentials) => {
      remoteClientDialog.openForPin(host, creds);
    },
    notify: showToast,
  });
  handleRemoteHostSwitched = (host) => remotePeerRuntime.onHostSwitched(host);

  const remoteClientDialog = createRemoteClientDialog(shell, {
    onHostPaired: async (host, creds) => {
      remotePeerRuntime.onPaired(host, creds);
      await remoteController.addPeerHost(host);
      showToast(`Terhubung ke ${host.name}.`, { tone: 'success' });
    },
    onPinAuthenticated: (host, sessionToken) => {
      remotePeerRuntime.onPinAuthenticated(host, sessionToken);
      showToast(`Akses ke ${host.name} dibuka.`, { tone: 'success' });
    },
    onHostUpdated: async (hostId, patch) => {
      await remoteController.updatePeerHost(hostId, patch);
      showToast('Informasi komputer remote diperbarui.', { tone: 'success' });
    },
    onHostRemoved: async (hostId) => {
      remotePeerRuntime.onHostRemoved(hostId);
      await remoteController.removePeerHost(hostId);
      showToast('Komputer remote dihapus dari daftar.', { tone: 'info' });
    },
  });
  openRemoteClientDialog = () => {
    remoteClientDialog.open();
  };
  openRemotePeerManageDialog = (host) => {
    remoteClientDialog.openManagePeer(host);
  };
  // Mount isolated peer view after local chat views so switching hosts never mixes state
  // and messagesEl stays adjacent to composerEl.
  mainEl.append(remotePeerRuntime.el);

  toaster = createToaster(shell);
  const contextMeter = createContextMeter(topbarContext, {
    popover: popoverMenu,
    async onCompact(conv, options) { await compactChat(conv, options); },
  });
  tasks.setToast((message, options) => toaster?.show(message, options));
  const clearUnreadOnFocus = () => tasks.clearActiveUnread();
  window.addEventListener('focus', clearUnreadOnFocus);
  document.addEventListener('visibilitychange', clearUnreadOnFocus);

  // Optional (off by default): extract pending session memories when the user leaves a conversation.
  // Shared suggestions wait for explicit promotion in the Memori tab.
  let lastActiveId = store.state.activeConversationId;
  const extractedMessageCounts = new Map();
  store.subscribe(() => {
    const currentId = store.state.activeConversationId;
    if (currentId === lastActiveId) return;
    const left = store.state.conversations.find(conv => conv.id === lastActiveId);
    lastActiveId = currentId;
    if (!left?.persisted || left.running || store.state.platformMode === 'demo') return;
    const messageCount = left.messages.length;
    if (!messageCount || extractedMessageCounts.get(left.id) === messageCount) return;
    memory.extractFrom(left).then(({ saved, skipped }) => {
      if (skipped === null || skipped === 'too-small') extractedMessageCounts.set(left.id, messageCount);
      const pending = saved.filter(item => item.row?.status === 'pending');
      if (pending.length) {
        toaster?.show(`${pending.length} memori dari "${left.title || 'percakapan sebelumnya'}" menunggu persetujuanmu di tab Memori percakapan itu.`);
      }
      saved = saved.filter(item => item.row?.status === 'active');
      if (!saved.length) {
        if (pending.length) rightPanel?.refreshMemory();
        return;
      }
      const label = { session: 'sesi', project: 'proyek', global: 'global' };
      const where = [...new Set(saved.map(item => label[item.scope]))].join(', ');
      toaster?.show(`${saved.length} memori disimpan otomatis (${where}).`, {
        tone: 'success',
        actionLabel: 'Urungkan',
        onAction: () => {
          void memory.undoSaved(saved).then(() => rightPanel?.refreshMemory())
            .catch(() => toaster?.show('Gagal mengurungkan memori.', { tone: 'error' }));
        },
      });
      rightPanel?.refreshMemory();
    }).catch(() => {});
  });

  async function newChat(projectId: string | null = null) {
    syncExtensions.close();
    if (await persistence.createNewChat(projectId)) composer.focusInput();
  }

  function closeDrawerIfNarrow() {
    if (window.innerWidth <= 760 && !sidebarResize.isCollapsed()) sidebarResize.toggleCollapsed(true);
  }
  const sidebar = createSidebar(sidebarEl, {
    toggleButton: sidebarToggleBtn,
    onStopConversation: tasks.stopConversation,
    getConversationStatus: conv => sidebarConversationStatus(conv, tasks.queue),
    hasAgentBrowser: conv => agentBrowser.isUsingBrowser(conv),
    onNewChat: () => { closeDrawerIfNarrow(); void newChat(null); },
    onNewChatInProject: (projectId) => { closeDrawerIfNarrow(); void newChat(projectId); },
    onOpenSearch: () => { closeDrawerIfNarrow(); searchModal.open(); },
    onSelectConversation(id) {
      closeDrawerIfNarrow();
      selectChat(id);
    },
    onRenameConversation: (id, title) => persistence.renameConversation(id, title),
    onMoveConversation: (id, projectId) => openMoveChat(id, projectId),
    onOpenMoveDialog: id => openMoveChat(id),
    onTogglePin: (id) => persistence.togglePinConversation(id),
    onArchiveConversation: (id) => persistence.archiveConversation(id),
    onDeleteConversation: (id, title) => deleteChatDialog.open(id, title),
    onNewProject() {
      projectDialog.open({ project: null, storageReady: store.state.storageReady, globalAgent: store.state.globalDefaults?.agent });
    },
    onEditProject(project) {
      projectDialog.open({ project, storageReady: store.state.storageReady, globalAgent: store.state.globalDefaults?.agent });
    },
    onTogglePinProject: (id, pinned) => persistence.togglePinProject(id, pinned),
    onArchiveProject: (id) => persistence.archiveProject(id),
    onDeleteProject: (id, name) => deleteProjectDialog.open(id, name),
    onOpenMenu: popoverMenu.open,
    getQuotaLevel(state) {
      const conv = state.conversations.find((c) => c.id === state.activeConversationId);
      return conv ? quotaLevel(quota.getSnapshot(), conv.activeAgent, conv.activeModel) : null;
    },
    onOpenSettings() {
      settingsDialog.open({
        storageReady: store.state.storageReady,
        defaults: store.state.globalDefaults,
      });
    },
    onOpenQuota: showQuotaPopover,
    remote: remoteController.switcherHandlers,
  });
  let announcedPairingId: string | null = null;
  refreshBrowserSidebar = () => sidebar.render(store.state);
  refreshRemoteUi = () => {
    sidebar.render(store.state);
    const remoteVisible = settingsDialog.refreshRemote();
    const pending = remoteController.settingsHandlers.getPendingPairing?.() ?? null;
    if (!pending || pending.challengeId === announcedPairingId) return;
    announcedPairingId = pending.challengeId;
    if (remoteVisible) return;
    showToast(`"${pending.deviceName}" meminta akses Remote.`, {
      tone: 'warning',
      actionLabel: 'Tinjau',
      onAction: () => openRemoteSettings?.(),
      ms: Math.max(8_000, pending.expiresAt - Date.now()),
    });
  };

  const permBanner = createPermissionBanner(permBannerEl, {
    onRequestAccess: handleRequestAccess,
  });

  /** Artifact scope follows the stored chat folder and its worktree source. */
  function artifactScope(home: string, conv = store.getActiveConversation()) {
    const projectRoot = conv?.worktree?.repo ?? (conv?.projectId ? conv.cwd : '');
    return { cwd: conv?.cwd || '~', home, projectRoot: projectRoot ? normalizePath(projectRoot, home) : '' };
  }

  async function imageScope() {
    if (!activePlatform) throw new Error('Platform belum siap.');
    return artifactScope(await activePlatform.fs.home());
  }

  const messagesView = createMessagesView(messagesEl, {
    ...tasks.messageHandlers,
    createAppView: app => appAccess.chatView(app),
    async onMemoryAction(id, approve) {
      const conv = store.getActiveConversation();
      const message = conv?.messages.find(item => item.id === id);
      if (!message?.memoryAction) return;
      try {
        message.memoryAction = await memory.resolveMemoryAction(conv, message.storedId ?? message.id, approve);
        if (approve && conv === store.getActiveConversation()) rightPanel?.refreshMemory();
      } catch (error) {
        const row = await persistence.getRepo()?.getMessage(message.storedId ?? message.id).catch(() => null);
        if (isMemoryAction(row?.meta?.memoryAction)) {
          message.memoryAction = row.meta.memoryAction;
        }
        throw error;
      } finally { store.notify(); }
    },
    onEditMessage: text => { composer.editText(text); },
    async loadImage(path) {
      if (!activePlatform) throw new Error('Platform belum siap.');
      const scope = await imageScope();
      return readImageDataUrl(activePlatform, path, scope);
    },
    // Chat links show the artifact in the right panel; only fall back to the system viewer when it cannot.
    // Chat thumbnails preview in the lightbox; if the image cannot be read, fall back to the panel and then the system viewer.
    async onOpenImage(path) {
      try {
        if (!activePlatform) throw new Error('Platform belum siap.');
        imageLightbox.open(path, await readImageDataUrl(activePlatform, path, await imageScope()));
        return;
      } catch { /* Fall through to the panel. */ }
      if (await rightPanel?.openArtifact(path).catch(() => false)) return;
      if (activePlatform) await openArtifact(activePlatform, path, await imageScope(), false).catch(() => {});
    },
    onOpenArtifact: path => void rightPanel?.openArtifact(path).catch(() => {}),
    onOpenChanges: path => rightPanel?.openChanges(path),
    // Local links in replies: previewable files open in the Artefak tab, other workspace files in the editor.
    onOpenLocalLink(href) {
      if (openWebLink(href, {
        openInPanel: url => rightPanel?.openBrowser(url),
        openOutside: url => { window.open(url, '_blank', 'noopener'); },
      })) return;
      const cwd = store.getActiveConversation()?.cwd || '';
      return openLocalLink(href, {
        cwd,
        exists: async relPath => {
          if (!activePlatform || !canSend(store.state)) return false;
          await resolveSafePath(activePlatform, cwd, relPath, { mustExist: true, file: true });
          return true;
        },
        isCredential: isCredentialPath,
        isPreviewable: path => Boolean(getArtifactKind(path)),
        openPreview: async path => Boolean(await rightPanel?.openWorkspaceArtifact(path)),
        // The chat's own folder picks the editor window (or opens one), so the same relative path in two
        // folders always opens the right file.
        openEditor: async relPath => (codeEditor ? codeEditor.openFile(relPath, cwd) : false),
        toast: showToast,
      });
    },
    displayPath: path => displayPath(path, store.getActiveConversation().cwd || ''),
    describeQuota: (agent, model) => agent ? describeModelQuota(quota.getSnapshot(), agent, model ?? '') : '',
    artifactForStep: step => artifactPathForStep(step, artifactScope(homeDir)),
    suggestAgent: current => current ? suggestAgent({
      snapshot: quota.getSnapshot(), current, models: store.state.defaultModels,
    })?.agent ?? null : null,
    onContinueWith: (agent, messageId) => { if (agent) void turns.continueWith(agent, messageId); },
  });

  messagesEl.addEventListener('click', event => {
    const link = event.composedPath().find((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);
    if (!event.defaultPrevented && link && rightPanel?.openIssue(link.href)) event.preventDefault();
  }, { capture: true });

  setTauriLinkHandler((href, { external }) => openWebLink(href, {
    openInPanel: url => rightPanel?.openBrowser(url),
    openOutside: url => { window.open(url, '_blank', 'noopener'); },
  }, { external }));

  const sideChats = createSideChats({
    store, getPlatform: () => (canSend(store.state) ? activePlatform : null),
    notify: showToast,
  });
  openRemoteSideChat = (prompt: string) => {
    const conv = store.getActiveConversation();
    if (!conv) return;
    settingsDialog.close();
    const handled = sideChats.ask(conv, `/btw ${prompt}`);
    if (handled && sideChats.get(conv.id)?.messages.length) rightPanel?.showSideChat();
  };
  store.subscribe(() => {
    const conv = store.getActiveConversation();
    rightPanel?.renderSideChat(conv ? sideChats.get(conv.id) : null);
  });

  async function submitWithAttachments(conv: Conversation, text: string, attachments?: PendingAttachment[], clientKey?: string) {
    if (!attachments?.length) return tasks.submit(conv, { prompt: text, clientKey });
    const isDemoOrFake = store.state.platformMode === 'demo' || store.state.platformMode === 'fake';
    const files: string[] = [];
    const prompt = await buildPromptWithAttachments(activePlatform, text, attachments, isDemoOrFake, path => files.push(path));
    return tasks.submit(conv, { prompt, titleText: text || 'Lampiran', files, clientKey });
  }

  const composer = createComposer(composerEl, {
    onPickIssue: () => rightPanel?.pickIssue(),
    onExtensions: kind => syncExtensions.open(kind),
    popover: popoverMenu,
    onRequestModels: ensureModelsLoaded,
    getQuota: quota.getSnapshot,
    onOpenQuota: showQuotaPopover,
    onSendError: message => toaster?.show(typeof message === 'string' ? message : errorMessage(message), { tone: 'error' }),
    onSend(text, attachments) {
      const conv = store.getActiveConversation();
      if (sideChats.handles(text)) {
        const handled = sideChats.ask(conv, text, Boolean(attachments?.length));
        if (handled && sideChats.get(conv.id)?.messages.length) rightPanel?.showSideChat();
        return handled;
      }
      // Sending means looking at the reply; a message that only joins the queue leaves the view alone.
      if (!conv.running) messagesView.scrollToBottom(true);
      return submitWithAttachments(conv, text, attachments);
    },
    onStop: turns.stop,
    onAgentChange(agent) {
      const conv = store.getActiveConversation();
      conv.activeAgent = agent;
      conv.activeModel = '';
      conv.configuredModel = false;
      conv.activeEffort = 'medium';
      alignModel(conv);
      store.notify();
      ensureModelsLoaded(agent);
      const support = evaluateScopeSupport({
        agent,
        permission: conv.activePermission,
        additionalDirs: conv.additionalDirs,
        remote: agent === 'agy' && conv.remote,
      });
      if (!support.supported && support.reason) {
        toaster?.show(support.reason, { tone: 'warning' });
      }
    },
    onModelChange(modelId) {
      const conv = store.getActiveConversation();
      conv.configuredModel = conv.configuredModel && conv.activeModel === modelId;
      conv.activeModel = modelId;
      alignModel(conv);
      store.notify();
    },
    onEffortChange(effort) {
      const conv = store.getActiveConversation();
      conv.activeEffort = effort;
      store.notify();
    },
    onPermissionChange(perm) {
      const conv = store.getActiveConversation();
      const previous = conv.activePermission;
      void persistence.setConversationPermission(conv, perm);
      const support = evaluateScopeSupport({
        agent: conv.activeAgent,
        permission: conv.activePermission,
        additionalDirs: conv.additionalDirs,
        remote: conv.activeAgent === 'agy' && conv.remote,
      });
      if (!support.supported && support.reason) {
        toaster?.show(support.reason, { tone: 'warning' });
      }
      const tokens = modeSwitchTokens(conv, previous, conv.activePermission);
      if (!tokens) return;
      toaster?.show(t('mode_switch.cost', { count: formatCompactTokens(tokens) }), {
        actionLabel: t('mode_switch.compact'), ms: 15_000,
        onAction() {
          toaster?.show(t('mode_switch.compacting'), { ms: 60_000 });
          void compactChat(conv).then(done => {
            if (done === null) toaster?.show(t('mode_switch.compact_skipped'), { tone: 'warning' });
          });
        },
      });
    },
    onPickFiles() {
      // The installed app's window may not open the system file dialog, so pick files in-app.
      if (store.state.platformMode !== 'desktop' || !activePlatform?.fs?.list) return false;
      const conv = store.getActiveConversation();
      const platform = activePlatform;
      void filePicker.open({
        initialPath: conv?.cwd || '~',
        async onPick(paths) {
          const { files, errors } = await pickedFiles(platform, paths);
          await composer.handleFiles(files, conv);
          if (errors.length) toaster?.show(errors[0], { tone: 'error' });
        },
      });
      return true;
    },
    onOpenFolderScope(anchor) {
      const conv = store.getActiveConversation();
      const project = conv.projectId
        ? store.state.projects.find(item => item.id === conv.projectId) ?? null
        : null;
      if (!project) return;
      void (async () => {
        const folders = store.state.storageReady
          ? await persistence.projectFolders.list(project.id).catch(() => project.folders ?? [])
          : (project.folders ?? []);
        project.folders = folders;
        openFolderScopeMenu(popoverMenu, {
          anchor,
          project,
          folders,
          conv,
          async onChangeSelection(folderIds) {
            try {
              await persistence.setConversationFolders(conv, folderIds);
            } catch (error) {
              toaster?.show(errorMessage(error) || 'Gagal mengubah cakupan folder.', { tone: 'warning' });
            }
          },
          async onStartNewChat(folderIds) {
            await persistence.startNewChatWithFolders(project.id, folderIds);
          },
          onManageFolders() {
            projectDialog.open({
              project,
              storageReady: store.state.storageReady,
              globalAgent: store.state.globalDefaults?.agent,
            });
          },
        });
      })();
    },
    onOpenFolderPicker(currentCwd) {
      const conv = store.getActiveConversation();
      const blocked = folderChangeBlock(conv);
      if (blocked) {
        toaster?.show(blocked, { tone: 'warning' });
        return;
      }
      void folderPicker.open({
        initialPath: currentCwd || '~',
        onSelect(chosen) { void changeChatFolder(conv, chosen); },
      });
    },
    onSelectProject(projectId) {
      const conv = store.getActiveConversation();
      if (conv.persisted && conv.messages.length) {
        if (conv.projectId !== projectId) openMoveChat(conv.id, projectId);
        return;
      }
      conv.workdirMode = 'project';
      void persistence.applyProjectToActive(projectId);
    },
    onNewProject() {
      const conv = store.getActiveConversation();
      const blocked = isFreeChat(conv) && folderChangeBlock(conv);
      if (blocked) {
        toaster?.show(blocked, { tone: 'warning' });
        return;
      }
      projectDialog.open({
        storageReady: store.state.storageReady, globalAgent: store.state.globalDefaults?.agent,
        onCreated: isFreeChat(conv) ? async id => { await persistence.moveConversation(conv.id, id); } : undefined,
      });
    },
  });
  const syncExtensions = mountExtensions({
    onPageChange(open) {
      sidebar.setPluginOpen(open);
      for (const node of [topbar, platformStatus, permBannerEl, storageStatus, messagesEl, composerEl]) {
        node.inert = open;
      }
    },
    main: mainEl, sidebar: sidebarEl, composer: composerEl, rightPanel, popover: popoverMenu, closeDrawer: closeDrawerIfNarrow,
    notify: message => toaster?.show(message),
    persist: conv => {
      const chats = persistence.getChatsService();
      if (!chats) return Promise.resolve(null);
      return ensureStoredConversation(store, chats, conv);
    },
    pickFolder: (initialPath, onSelect) => folderPicker.open({ initialPath: initialPath || '~', onSelect }),
    pickPackage: (initialPath, onSelect) => {
      void filePicker.open({
        initialPath: initialPath || '~',
        singleFile: { title: 'Pilih paket MCPB', accept: name => /\.mcpb$/i.test(name) },
        async onPick([file]) { if (file) await onSelect(file); },
      });
    },
    context: () => {
      const scope = artifactScope(homeDir);
      return { platform: activePlatform, repo: persistence.getRepo(), conv: store.getActiveConversation(),
        projects: store.state.projects.map(p => ({ ...p, path: normalizePath(p.path, homeDir) })),
        folder: scope.projectRoot || normalizePath(scope.cwd, homeDir) };
    },
    async start(root) {
      const project = store.state.projects.find(p => (p.internalPath || normalizePath(p.path, homeDir)) === root);
      const conv = await persistence.createNewChat(project?.id ?? null);
      if (conv) composer.editText('$stasiunai-create-skills ');
      return conv;
    },
  });
  composer.queueSlot.append(tasks.queueStrip.el);
  tasks.mountWorktreePill({ slot: composer.pillSlot, popover: popoverMenu, host: shell });
  tasks.mountResumePill({ slot: composer.pillSlot });
  tasks.mountTurnDock(composer.dockSlot, composer.pillSlot);

  store.subscribe(update => {
    const { state } = store;
    runUiUpdate('opening screen', () => opening.render(state));
    const conv = store.getActiveConversation();
    runUiUpdate('extensions', () => syncExtensions(conv));
    if (update?.scope === 'quota') {
      runUiUpdate('sidebar', () => sidebar.render(state));
      runUiUpdate('composer', () => composer.render(state, conv));
      runUiUpdate('tasks', () => tasks.render(conv));
      runUiUpdate('messages', () => messagesView.render(conv));
      return;
    }
    // Background chats also need a visible indicator while the agent waits for permission.
    if (update?.approvalsChanged) runUiUpdate('sidebar', () => sidebar.render(state));
    if (update && update.conversation !== conv) return;
    const sid = conv.sessions[conv.activeAgent];
    const sessionLabel = sid ? `Sesi: ${sid.slice(0, 14)}` : '';
    if (topbarSession.textContent !== sessionLabel) topbarSession.textContent = sessionLabel;
    if (update) {
      const msg = update.message;
      if (msg) runUiUpdate('message', () => messagesView.updateMessage(msg));
      if (update.stepsChanged) runUiUpdate('right panel', () => rightPanel?.updateTurn({ ...update, conversation: conv }));
      // Streamed updates skip the full render, so the permission card needs its own refresh.
      if (update.approvalsChanged) runUiUpdate('tasks', () => tasks.render(conv));
      return;
    }

    topbarTitle.textContent = conv.title;
    topbarTitle.title = conv.title;
    runUiUpdate('context meter', () => contextMeter.render(conv));
    runUiUpdate('sidebar', () => sidebar.render(state));
    runUiUpdate('permission banner', () => permBanner.render(state.platformMode, state.accessState));
    platformStatus.hidden = !platformError;
    platformStatus.textContent = platformError;
    storageBanner.render(state.historyError, state.restoringQueue);
    runUiUpdate('composer', () => composer.render(state, conv));
    runUiUpdate('messages', () => messagesView.render(conv));
    runUiUpdate('tasks', () => tasks.render(conv));
    runUiUpdate('right panel', () => rightPanel?.setConversation(conv));
    runUiUpdate('code editor', () => codeEditor?.setConversation(conv));
    runUiUpdate('android', devices.render);
    runUiUpdate('agent-device', agentDevice.render);
    runUiUpdate('dev servers', () => devServers.render());
    runUiUpdate('agent browser', () => agentBrowser.render());
  });
  const stopRemotePublishing = bindRemoteConversationPublishing(store, {
    getRemoteState: remoteController.getState,
    isLocalHostActive: remoteController.isLocalHostActive,
    getWatchedIds: () => remoteCommands?.watchedIds(),
    refreshProjectGit: refreshRemoteProjectGit,
    syncLocalWorkspace: () => remoteController.syncLocalWorkspace(buildLocalWorkspaceSnapshot()),
    publishConversation: conv => {
      void remoteController.publishConversation(conv.id, buildRemoteConversation(conv)).catch(() => {});
    },
    syncCheckpoints: syncRemoteCheckpoints,
  });
  store.notify();

  // Keyboard shortcuts
  window.addEventListener('keydown', (event) => {
    if (opening.isOpen() || event.defaultPrevented || (event.target instanceof Element && event.target.closest('dialog'))) return;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'n') {
      event.preventDefault();
      void newChat();
    } else if (mod && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      searchModal.open();
    } else if (mod && event.key.toLowerCase() === 'b') {
      event.preventDefault();
      sidebarResize.toggleCollapsed();
    }
  });

  function busyState() {
    return {
      runningCount: store.countRunning(),
      hasBackgroundWork: store.hasBackgroundWork(),
      queuedCount: tasks.queue.all().filter(item => item.status === 'queued').length,
      hasDirtyFiles: Boolean(codeEditor?.hasDirtyFiles()),
    };
  }

  function bindTauriWindow() {
    if (store.state.platformMode !== 'tauri') return;
    unsubscribe();
    bindQuitGuard(store.subscribe, () => quitGuard(busyState()), setTauriQuitGuard);
    bindPreventSleep(store.subscribe, () => {
      const busy = busyState();
      return busy.runningCount > 0 || busy.hasBackgroundWork;
    }, setTauriPreventSleep);
  }
  const unsubscribe = store.subscribe(bindTauriWindow);

  remoteConversationStatus = conv => sidebarConversationStatus(conv, tasks.queue);
  remoteCommands = createRemoteCommandHandler({
    getConversations: () => store.state.conversations,
    getActiveConversation: () => store.getActiveConversation(),
    isReady: () => canSend(store.state),
    ensureLoaded: conv => persistence.ensureLoaded(conv),
    publish: (conv, options) => {
      void remoteController.publishConversation(conv.id, buildRemoteConversation(conv), options).catch(() => {});
    },
    async openArtifact(device, id, conv, message, path) {
      if (!activePlatform || !remoteController.isTauriSingleHost()) return false;
      const home = await activePlatform.fs.home();
      const scope = artifactScope(home, conv);
      // A chat with no selected folder uses the home directory as its working directory.
      const bytes = await readRemoteArtifact(activePlatform, message, path, {
        home, cwd: normalizePath(scope.cwd, home) === normalizePath(home) ? '' : scope.cwd,
        projectRoot: scope.projectRoot === normalizePath(home) ? '' : scope.projectRoot,
      });
      if (!bytes) return false;
      await putTauriRemoteFile(device, id, bytes);
      return true;
    },
    async browserSnapshot(device, id, conv) {
      if (!activePlatform || !remoteController.isTauriSingleHost()) return null;
      const snap = await agentBrowser.snapshot(conv);
      if (!snap) return null;
      await putTauriRemoteFile(device, id, snap.bytes);
      return { title: snap.title, takenAt: snap.takenAt };
    },
    takeUpload: (device, id) => remoteController.isTauriSingleHost() ? takeTauriRemoteUpload(device, id) : Promise.resolve(null),
    submit: submitWithAttachments,
    retry: (conv, message, onNeedsConfirmation) => tasks.queue.retry(conv, message, {}, onNeedsConfirmation),
    hasProject: id => store.state.projects.some(project => project.id === id && !project.archived),
    async canUseWorktree(projectId) {
      const project = store.state.projects.find(item => item.id === projectId && !item.archived);
      return Boolean(project && await remoteProjectGit.check(project.path));
    },
    hasMultipleFolders: id => hasMultipleFolders(store.state.projects.find(project => project.id === id)),
    createChat: persistence.createBackgroundChat,
    discardChat: persistence.discardBackgroundChat,
    parseModel: payload => parseModelChoice(store.state, payload),
    setModel(conv, choice) {
      applyModelChoice(conv, choice);
      alignModel(conv);
      store.notify();
    },
    setPermission: (conv, permission) => persistence.setConversationPermission(conv, permission),
    manageChats: {
      rename: (id, title) => persistence.renameConversation(id, title, { propagate: true }),
      pin: (id, pinned) => persistence.togglePinConversation(id, pinned, { propagate: true }),
      archive: id => persistence.archiveConversation(id, { propagate: true }),
    },
    refreshQuota: () => void quota.refreshAll({ force: true }),
    runQueueAction: (conv, action, itemId) => runQueueAction(conv, tasks.queue, action, itemId),
    stop: conv => turns.stop(conv),
    answerApproval: (conv, approvalId, allow) => turns.answerApproval(conv, approvalId, allow),
    answerQuestion: (conv, message, answer) => tasks.queue.answer(conv, message, answer),
    dismissQuestion: (conv, message) => tasks.queue.dismissQuestion(conv, message),
    updateHostName: hostName => remoteController.settingsHandlers.onUpdate({ hostName }),
    onApprovalAnswered: allow => showToast(allow
      ? 'Tindakan disetujui dari perangkat remote.' : 'Tindakan ditolak dari perangkat remote.', { tone: 'info' }),
  });

  // In non-Tauri mode, poll pending pairing approvals / queued commands from files.
  // In Tauri single-host mode, the Rust gateway pushes commands & state via Channel.
  const remoteSyncTimer = setInterval(() => {
    if (!store.state.storageReady || !remoteController.getState().enabled || remoteController.isTauriSingleHost()) return;
    void remoteController.refreshPendingPairing().catch(() => {});
    void remoteController.drainRemoteCommands().catch(() => {});
  }, 1_500);
  const peerHealthTimer = setInterval(() => {
    if (!store.state.storageReady || !remoteController.hasPeerHosts()) return;
    void remoteController.refreshAllPeerStatuses().catch(() => {});
  }, 15_000);
  window.addEventListener('beforeunload', () => {
    clearInterval(remoteSyncTimer);
    clearInterval(peerHealthTimer);
    remotePeerRuntime.dispose();
  });
  window.addEventListener('pagehide', event => {
    if (!event.persisted) stopRemotePublishing();
  });

  // Always confirm before closing/reloading in desktop mode; otherwise warn only when busy or dirty (SPEC §4).
  bindCloseGuard(window, () => shouldConfirmBeforeUnload({
    platformMode: store.state.platformMode, ...busyState(),
  }));
}

/** Not awaited: a large database must not delay the opening screen. A failure is already in the log. */
function startDailyBackup(platform: Platform): void {
  void runDailyBackup(platform).catch(() => {});
}

async function activate(mode: 'desktop' | 'tauri' | 'bridge' | 'demo' | 'fake', platform: Platform) {
  const access = mode === 'desktop' ? await platform.accessState() : 'granted';
  activePlatform = platform;
  // The demo has no disk to write to. Without access yet, lines wait in memory until it is granted.
  if (mode !== 'demo' && mode !== 'fake' && access === 'granted') void appLog.attach(platform);
  appLog.info('app', 'app-open', { version: APP_VERSION, platform: mode });
  store.state.accessState = access;
  store.state.platformMode = mode;
  const opening = persistence.init(platform);
  if (opening) await opening;
  else {
    store.notify();
    await ensureModelsLoaded(store.getActiveConversation().activeAgent);
  }
  if (store.state.storageReady) startDailyBackup(platform);
  if (canSend(store.state) && !store.state.storageError) {
    quota.start();
    loadHomeDir();
    void remoteController.init(platform).then(() => {
      remoteController.syncLocalWorkspace(buildLocalWorkspaceSnapshot());
      for (const conv of store.state.conversations) {
        if (conv.id === store.state.activeConversationId || conv.running) {
          void remoteController.publishConversation(conv.id, buildRemoteConversation(conv)).catch(() => {});
        }
      }
      syncRemoteCheckpoints();
    }).catch(() => {});
  }
  if (!store.state.preloadingModels) return;
  if (!store.state.storageError) {
    const catalogs = Promise.all((['claude', 'codex', 'agy'] as const).map(agent => ensureModelsLoaded(agent)));
    // A slow or hung CLI must not hold the opening screen; its list keeps loading behind the app.
    await Promise.race([catalogs, new Promise(resolve => setTimeout(resolve, 8_000))]);
  }
  store.state.preloadingModels = false;
  store.notify();
}

// Language is applied before the first render so the shell never flashes the wrong language.
captureGlobalErrors(window);
window.addEventListener('pagehide', () => {
  appLog.info('app', 'ui-close');
  void appLog.flush();
});
setLocale(readSavedLocale());
document.documentElement.lang = getLocale();

/** The previous run left its marker behind: a crash, a force quit, or a power cut. */
async function announcePreviousExit() {
  const previous = await getTauriPreviousExit().catch(() => null);
  if (!previous) return;
  appLog.warn('app', 'previous-exit-unclean', { code: previous.crashed ? 'panic' : 'unknown' });
  showToast(t('diagnostics.unclean_exit'), {
    tone: 'warning', actionLabel: t('diagnostics.heading'), ms: 30_000, onAction: () => openDiagnostics?.(),
  });
}

// Render immediately before awaiting desktop capability (per desktop-api.md).
applyTheme(store.state.theme);
applyCodeAppearance(document.documentElement, codeAppearance);
void loadCodeFonts();
mountChatShell();
detectPlatform({ root, store, activate }).then(async () => {
  if (store.state.platformMode !== 'tauri') return;
  void announcePreviousExit();
  await listenForNotificationClicks(id => {
    openNotificationChat(store.state, id, target => openChatById?.(target), showToast);
  }).catch(() => console.warn('Klik notifikasi tidak tersedia.'));
}).catch(error => {
  appLog.error('app', 'platform-failed', errorFields(error));
  platformError = errorMessage(error) || 'Gagal menyiapkan StasiunAI.';
  store.state.platformMode = 'unavailable';
  store.notify();
});
