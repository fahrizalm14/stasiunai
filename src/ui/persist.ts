import type { openStore } from '../core/store/repo.js';
import { freeChatFolder, isFreeChat } from './free-chat.js';
import { dataFolder, findRecoveryBackups, openAppStore, restoreAppStore, type RecoveryBackup } from '../core/store/open-app-store.js';
import { t } from '../core/i18n/index.js';
import { createConversationService } from '../core/conversations.js';
import { createProjectService, DEFAULTS_SETTING } from '../core/projects.js';
import { createWorkspaceFiles, type WorkspaceFiles } from '../core/workspace-files.js';
import { applyWorktree, getVisibleConversations, mapStoredConversation, mapStoredMessage } from './stored-chat.js';
import { ensureStoredConversation, reserveConversationId } from './turns.js';
import { activeTurnPrompt } from './turn-dock.js';
import { backgroundWorkFor } from '../core/background-work.js';
import { createConversation, isEmptyDraft, normalizePermission } from './state.js';
import type {
  AgentId, ChatMessage, Conversation, EffortLevel, GlobalDefaults, PermissionPreset, Project, Store,
} from './state.js';
import { storageErrorCode, waitForStorageRetry } from '../core/storage-retry.js';
import type { Platform } from '../platform/contract.js';
import { isScopeLocked, resolveFolderScope } from '../core/folder-scope.js';
import { ChatMoveError } from '../core/store/chat-move.js';
import { applyMove, moveBlockReason, planMove, type MoveChatOptions, type MovePlan } from './move-chat.js';
import type { ChatWorkingLocation, ConversationRecord, CompactionRecord, ProjectFolderRecord, ProjectRecord } from '../core/store/records.js';
import type { Handoff } from '../core/store/handoffs.js';
import { appLog, errorFields } from '../core/log/logger.js';

type Repo = Awaited<ReturnType<typeof openStore>>;
type ChatService = ReturnType<typeof createConversationService>;
type ProjectService = ReturnType<typeof createProjectService>;

/** Settings and the chat's starting values, applied when a chat is opened or moved. */
interface ConversationDefaults {
  activeAgent: AgentId;
  activeModel: string;
  configuredModel: boolean;
  activeEffort: EffortLevel;
  activePermission: PermissionPreset;
  cwd: string;
}

/** Result of moving a chat: stored row, or the defaults of a chat that is not saved yet. */
interface MoveResult {
  plan: MovePlan;
  defaults?: ConversationDefaults | null;
  row?: ConversationRecord;
  locations?: ChatWorkingLocation[];
}

class MoveBlockedError extends Error {}

export interface PersistenceDeps {
  store: Store;
  hasQueuedWork?: (id: string) => boolean;
  openStoreImpl?: (platform: Platform) => ReturnType<typeof openStore>;
  createChats?: typeof createConversationService;
  createProjects?: typeof createProjectService;
  onAlignModel?: (conv: Conversation) => void;
  ensureModelsLoaded?: (agent: AgentId) => unknown;
  onConversationLoaded?: (conv: Conversation) => Promise<void> | void;
  onStorageReady?: (repo: Repo) => Promise<void> | void;
  /** Work kept for retries must follow the chat to its new folder. */
  onConversationMoved?: (conv: Conversation) => void;
  onArchiveConversation?: (conv: Conversation) => Promise<unknown> | void;
}

const AGENTS: readonly AgentId[] = ['claude', 'codex', 'agy'];
const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];
const PERMISSIONS: readonly PermissionPreset[] = ['read-only', 'edit', 'ask'];

/** Same mapping as the core project view: unknown stored values become null. */
function toProject(record: ProjectRecord, folders?: ProjectFolderRecord[]): Project {
  return {
    ...record,
    defaultAgent: oneOf(record.defaultAgent, AGENTS) ?? null,
    defaultEffort: oneOf(record.defaultEffort, EFFORTS) ?? null,
    permission: oneOf(record.permission, PERMISSIONS) ?? null,
    ...(folders ? { folders } : {}),
  };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find(item => item === value);
}

/** Saved defaults are plain JSON from SQLite; keep only fields with the expected type. */
function readGlobalDefaults(saved: unknown): GlobalDefaults | null {
  if (!saved || typeof saved !== 'object') return null;
  const record = saved as Record<string, unknown>;
  return {
    agent: oneOf(record.agent, AGENTS),
    model: typeof record.model === 'string' ? record.model : undefined,
    effort: oneOf(record.effort, EFFORTS),
    permission: oneOf(record.permission, PERMISSIONS),
    cwd: typeof record.cwd === 'string' ? record.cwd : undefined,
  };
}

/**
 * Restore agent-switch and compaction dividers after the messages they followed.
 */
function withHistoryDividers(
  messages: ChatMessage[],
  handoffs: Handoff[],
  compactions: CompactionRecord[],
): ChatMessage[] {
  const after = new Map<string, ChatMessage[]>();
  function append(messageId: string, divider: ChatMessage) {
    const list = after.get(messageId) ?? [];
    list.push(divider);
    after.set(messageId, list);
  }
  for (const handoff of [...handoffs].reverse()) {
    append(handoff.uptoMessageId, {
      id: `div-${handoff.id}`, role: 'divider', createdAt: handoff.createdAt,
      // The store keeps agent ids as plain strings; they are validated when written.
      fromAgent: (handoff.fromAgent ?? undefined) as AgentId | undefined,
      toAgent: handoff.toAgent as AgentId, toModel: handoff.toModel ?? undefined, summary: handoff.summary,
    });
  }
  for (const { agent, lastMessageId, createdAt = 0, summary } of compactions) {
    const anchor = messages.find(message => message.id === lastMessageId)
      ?? messages.findLast(message => message.createdAt <= createdAt);
    if (anchor) append(anchor.id, {
      id: `div-compact-${agent}`, role: 'divider', kind: 'compact', toAgent: agent as AgentId, createdAt, summary,
    });
  }
  return messages.flatMap(message => [
    message, ...(after.get(message.id) ?? []).sort((a, b) => a.createdAt - b.createdAt),
  ]);
}

function conversationDefaults(defaults: GlobalDefaults = {}): ConversationDefaults {
  return {
    activeAgent: defaults.agent ?? 'claude',
    activeModel: defaults.model ?? '',
    configuredModel: Boolean(defaults.model),
    activeEffort: defaults.effort ?? 'medium',
    activePermission: normalizePermission(defaults.permission),
    cwd: defaults.cwd ?? '~',
  };
}

export function createPersistence({
  store,
  hasQueuedWork = () => false,
  openStoreImpl = openAppStore,
  createChats = createConversationService,
  createProjects = createProjectService,
  onAlignModel = () => {},
  ensureModelsLoaded = async () => {},
  onConversationLoaded = async () => {},
  onStorageReady = async () => {},
  onConversationMoved = () => {},
  onArchiveConversation = async () => {},
}: PersistenceDeps) {
  const { state } = store;
  let repo: Repo | null = null;
  let chats: ChatService | null = null;
  let projects: ProjectService | null = null;
  let workspace: WorkspaceFiles | null = null;
  let initialization: Promise<void> | null = null;
  let startupCode: string | undefined;
  let folder = '';
  let home = '~';

  function configureFreeChat(conv: Conversation, id: string = crypto.randomUUID()): void {
    if (conv.projectId || conv.worktree) return;
    if (!conv.persisted) reserveConversationId(conv, id);
    conv.freeChatId = id;
    conv.cwd = freeChatFolder(home, id);
  }
  let recoveryBackups: RecoveryBackup[] = [];
  let recoveryError = '';
  let listSeq = 0;
  let navigationSeq = 0;
  const reads = new WeakMap<Conversation, Promise<void>>();
  const mutations = new WeakMap<Conversation, Promise<void>>();

  // Keep conversation identity for the composer drafts, attachments and reading anchors.
  // A chat waiting for the user keeps its messages: the sidebar reads the waiting status from them.
  const recent = new Set<Conversation>();
  const unloaded = new WeakSet<Conversation>();
  store.subscribe(update => {
    if (update || !state.storageReady || state.restoringQueue) return;
    const active = store.getActiveConversation();
    if (!active) return;
    recent.delete(active);
    recent.add(active);
    for (const oldest of recent) {
      if (recent.size <= 5) break;
      recent.delete(oldest);
    }
    for (const conv of state.conversations) {
      if (!conv.loaded || !conv.persisted || recent.has(conv) || conv.running || conv.localHistory
        || conv.creating || conv.deleting || reads.has(conv) || hasQueuedWork(conv.id)
        || store.backgroundWork.hasConversation(conv.id)
        || activeTurnPrompt(conv) || conv.messages.some(message => message.savePending)) continue;
      conv.messages = [];
      conv.loaded = false;
      unloaded.add(conv);
    }
  });

  /** Services exist only after storage is ready; callers that need them fail with a clear message. */
  function requireRepo(): Repo {
    if (!repo) throw new Error('Penyimpanan belum siap.');
    return repo;
  }
  function requireChats(): ChatService {
    if (!chats) throw new Error('Penyimpanan belum siap.');
    return chats;
  }
  function requireProjects(): ProjectService {
    if (!projects) throw new Error('Penyimpanan belum siap.');
    return projects;
  }

  function syncConversationRows(rows: ConversationRecord[]) {
    const byId = new Map(state.conversations.map(conv => [conv.id, conv]));
    state.visibleConversationIds = rows.map(row => {
      const existing = byId.get(row.id);
      const conv = mapStoredConversation(row, existing);
      if (!existing) state.conversations.push(conv);
      return conv.id;
    });
  }

  function init(platform: Platform, restored?: Repo): Promise<void> | undefined {
    if (platform?.kind !== 'bridge' && platform?.kind !== 'tauri' &&
        !(platform?.kind === 'desktop' && state.accessState === 'granted')) return;
    if (initialization || state.storageReady) return initialization ?? undefined;
    state.storageOpening = true;
    state.storageError = '';
    startupCode = undefined;
    recoveryBackups = [];
    recoveryError = '';
    initialization = (async () => {
      home = await platform.fs?.home?.().catch(() => '~') ?? '~';
      for (const delay of [500, 1500, null]) {
        try {
          await initialize(platform, restored);
          return;
        } catch (error) {
          startupCode = storageErrorCode(error);
          appLog.error('db', 'open-failed', errorFields(error));
          if (startupCode === 'EDBCORRUPT' || startupCode === 'EDBNEWER' || startupCode === 'EDBACCESS') break;
          if (delay !== null) await waitForStorageRetry(delay);
        }
      }
      folder = await dataFolder(platform).catch(() => '~/.stasiunai');
      if (startupCode === 'EDBCORRUPT') recoveryBackups = await findRecoveryBackups(platform);
      const active = store.getActiveConversation();
      if (isEmptyDraft(active) && !active.freeChatId && active.cwd === '~') configureFreeChat(active);
      state.storageError = startupMessage();
    })().finally(() => {
      initialization = null;
      state.storageOpening = false;
      store.notify();
      void ensureModelsLoaded(store.getActiveConversation().activeAgent);
    });
    store.notify();
    return initialization;
  }

  function startupMessage(): string {
    switch (startupCode) {
      case 'EDBCORRUPT': return t('storage.corrupt');
      case 'EDBNEWER': return t('storage.newer');
      case 'EDBACCESS': return t('storage.access', { folder });
      case 'ELOCKED': return t('storage.locked');
      case 'EBACKUP': return t('storage.backup');
      default: return t('storage.unavailable');
    }
  }

  async function recover(platform: Platform, approved: RecoveryBackup): Promise<void> {
    if (initialization || startupCode !== 'EDBCORRUPT' || !recoveryBackups.includes(approved)) return;
    let restored: Repo | null;
    try {
      restored = await restoreAppStore(platform, approved);
    } catch (error) {
      const archive = (error as { archive?: string } | null)?.archive;
      if (storageErrorCode(error) === 'EDBROLLBACK' && archive) {
        recoveryBackups = [];
        recoveryError = t('storage.rollback_failed', { folder: archive });
      } else {
        recoveryError = t('storage.restore_failed');
      }
      store.notify();
      throw error;
    }
    if (restored) await init(platform, restored);
  }

  async function initialize(platform: Platform, restored?: Repo): Promise<void> {
    try {
      const db = restored ?? await openStoreImpl(platform);
      const chatService = createChats(platform, db);
      const projectService = createProjects(platform, db);
      const [projRows, savedDefaults, resolvedGlobal] = await Promise.all([
        projectService.list({ archived: false }),
        db.getSetting(DEFAULTS_SETTING, null),
        projectService.resolveDefaults(null),
      ]);
      const hydratedProjects: Project[] = await Promise.all(projRows.map(async proj => ({
        ...proj,
        folders: await projectService.listFolders(proj.id).catch(() => []),
      })));

      const active = store.getActiveConversation();
      if (!active.persisted && !active.messages.length && !active.projectId) {
        Object.assign(active, conversationDefaults(resolvedGlobal));
        configureFreeChat(active);
        onAlignModel(active);
      }
      state.projects = hydratedProjects;
      state.globalDefaults = readGlobalDefaults(savedDefaults);
      repo = db;
      workspace = typeof db.listWorkspaceCleanup === 'function' ? createWorkspaceFiles(platform, db) : null;
      chats = chatService;
      projects = projectService;
      await refreshConversations({ initializing: true });
      state.storageReady = true;
      void retryCleanup();
      // The platform must be accessible to inspect worktrees and reattach bridge sessions.
      // Keep the composer locked until recovery has reserved the running chats.
      state.restoringQueue = true;
      state.storageOpening = false;
      store.notify();
      try { await onStorageReady(db); }
      catch { state.historyError = 'Gagal memulihkan antrean. Muat ulang untuk mencoba lagi.'; }
      finally { state.restoringQueue = false; }
    } catch (error) {
      repo = chats = projects = workspace = null;
      state.storageReady = false;
      state.projects = [];
      state.globalDefaults = null;
      state.visibleConversationIds = null;
      throw error;
    }
  }

  async function refreshConversations({ initializing = false } = {}): Promise<void> {
    if (!chats || (!state.storageReady && !initializing)) return;
    const seq = ++listSeq;

    try {
      const rows = await requireChats().list({ archived: null });
      if (seq !== listSeq) {
        if (initializing) return refreshConversations({ initializing });
        return;
      }
      state.archivedConversationRows = rows.filter(row => row.archived);
      syncConversationRows(rows.filter(row => !row.archived));
      state.historyError = '';
    } catch (error) {
      if (initializing) throw error;
      if (seq === listSeq) state.historyError = 'Gagal memuat daftar percakapan.';
    }
    store.notify();
  }

  /** Search stored conversations via SQLite FTS for the search modal. */
  async function searchConversations(query: string): Promise<ConversationRecord[]> {
    const clean = query.trim();
    if (!chats || !state.storageReady || !clean) return [];
    const rows = await requireChats().list({ archived: false, query: clean });
    // Ensure matched conversations exist in memory so selecting one can open it immediately.
    const byId = new Map(state.conversations.map(conv => [conv.id, conv]));
    for (const row of rows) {
      if (!byId.has(row.id)) {
        state.conversations.push(mapStoredConversation(row));
      }
    }
    return rows;
  }

  async function resolveDefaults(projectId: string | null | undefined) {
    const defaults = await requireProjects().resolveDefaults(projectId);
    const project = state.projects.find(item => item.id === projectId);
    const globalAgent = state.globalDefaults?.agent ?? 'claude';
    // A global model belongs to the global agent's catalog.
    if (project?.defaultAgent && project.defaultAgent !== globalAgent && !project.defaultModel) {
      return { ...defaults, model: undefined };
    }
    return defaults;
  }

  async function loadConversation(conv: Conversation): Promise<void> {
    conv.loadError = '';
    store.notify();
    try {
      const [opened, defaults] = await Promise.all([
        requireChats().open(conv.id), resolveDefaults(conv.projectId),
      ]);
      if (!opened) throw new Error('Missing conversation');
      const locations = opened.workingLocations ?? [];
      const messages = withHistoryDividers(opened.messages.map(mapStoredMessage), opened.handoffs ?? [], opened.compactions ?? []);
      const last = messages.findLast(message => message.role === 'assistant');
      if (unloaded.delete(conv)) {
        // The user may have picked a different agent or model since the last reply.
        conv.messages = messages;
        conv.loaded = true;
        if (!conv.permissionOverride) conv.activePermission = inheritedPermission(conv);
      } else {
        Object.assign(conv, conversationDefaults(defaults), {
          messages, sessions: { ...opened.sessions }, lastMessageAgent: last?.agent ?? null, loaded: true,
        });
        applyWorktree(conv, opened.conversation);
        if (opened.conversation?.folderPath === freeChatFolder(home, conv.id)) configureFreeChat(conv, conv.id);
        // A permission the chat chose outlives the reload; without one, the project or global default applies.
        conv.permissionOverride = Boolean(opened.conversation?.permission);
        if (conv.permissionOverride) conv.activePermission = normalizePermission(opened.conversation.permission);
        if (last) {
          if (last.agent !== defaults.agent) conv.activeModel = '';
          conv.activeAgent = last.agent ?? conv.activeAgent;
          conv.activeModel = last.model || conv.activeModel;
          conv.configuredModel = Boolean(conv.activeModel);
          conv.activeEffort = last.effort || conv.activeEffort;
        }
      }
      conv.scopeLocations = locations;
      if (locations.length >= 1) {
        const location = locations[0];
        conv.cwd = location.workingPath;
        conv.additionalDirs = locations.slice(1).map(loc => loc.workingPath);
        conv.selectedFolderIds = locations.map(loc => loc.folderId).filter((id): id is string => Boolean(id));
        if (conv.worktree && location.originPath !== conv.worktree.repo) conv.worktree.origin = location.originPath;
      }
    } catch {
      conv.loadError = 'Gagal membuka riwayat. Pilih percakapan ini lagi untuk mencoba ulang.';
      return;
    }
    try { await onConversationLoaded(conv); } catch { /* Queue decorations are optional. */ }
  }

  /** Load history without selecting the chat, e.g. to run its queued messages in the background. */
  async function ensureLoaded(conv: Conversation): Promise<void> {
    if (!chats || conv.loaded) return;
    if (!reads.has(conv)) reads.set(conv, loadConversation(conv).finally(() => reads.delete(conv)));
    await reads.get(conv);
    onAlignModel(conv);
  }

  async function openConversation(id: string): Promise<void> {
    let conv = state.conversations.find(item => item.id === id);
    if (!conv || conv.archived) {
      const row = state.archivedConversationRows.find(item => item.id === id);
      if (!row) return;
      if (!conv) {
        conv = mapStoredConversation(row);
        state.conversations.push(conv);
      }
    }
    navigationSeq++;
    store.selectConversation(id);
    if (chats && !conv.loaded) {
      if (!reads.has(conv)) reads.set(conv, loadConversation(conv).finally(() => reads.delete(conv)));
      await reads.get(conv);
    }
    onAlignModel(conv);
    store.notify();
    if (conv.loaded) void ensureModelsLoaded(conv.activeAgent);
  }

  async function createNewChat(projectId: string | null = null): Promise<Conversation | undefined> {
    const seq = ++navigationSeq;
    if (initialization && state.storageOpening) await initialization;
    if (seq !== navigationSeq) return;
    const draft = state.conversations.find(conv =>
      !conv.archived && conv.projectId === projectId && isEmptyDraft(conv) && (projectId || isFreeChat(conv)));
    if (draft) {
      store.selectConversation(draft.id);
      onAlignModel(draft);
      store.notify();
      void ensureModelsLoaded(draft.activeAgent);
      return draft;
    }
    let defaults: ConversationDefaults | undefined;
    try {
      if (projects) defaults = conversationDefaults(await resolveDefaults(projectId));
    } catch {
      if (seq === navigationSeq) {
        state.historyError = 'Gagal memuat pengaturan chat baru. Coba lagi.';
        store.notify();
      }
      return;
    }
    if (seq !== navigationSeq) return;
    const conv = store.addConversation({ ...defaults, projectId });
    configureFreeChat(conv);
    if (projectId) {
      const project = state.projects.find(item => item.id === projectId);
      if (project) applyScopeToDraft(conv, project);
    }
    onAlignModel(conv);
    store.notify();
    void ensureModelsLoaded(conv.activeAgent);
    return conv;
  }

  function applyScopeToDraft(conv: Conversation, project: Project, selectedIds?: readonly string[] | null): void {
    const folders = project.folders ?? [];
    const scope = resolveFolderScope(
      { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
      folders,
      selectedIds,
    );
    conv.cwd = scope.cwd;
    conv.additionalDirs = scope.additionalDirs;
    conv.selectedFolderIds = selectedIds == null ? scope.selectedIds : [...selectedIds];
    conv.scopeLocations = undefined;
    conv.chatBaseHead = null;
    conv.worktreeGitPaths = undefined;
    conv.gitBase = null;
    conv.gitBaseFor = undefined;
  }

  async function setConversationFolders(conv: Conversation, folderIds: string[]): Promise<void> {
    const project = conv.projectId ? state.projects.find(item => item.id === conv.projectId) : null;
    if (!project) return;
    applyScopeToDraft(conv, project, folderIds);
    if (conv.persisted && repo && !isScopeLocked(conv) && conv.selectedFolderIds?.length) {
      await repo.selectChatFolders(conv.id, conv.selectedFolderIds);
      const locations = await repo.getEffectiveChatLocations(conv.id);
      conv.scopeLocations = locations;
      if (locations.length >= 1) {
        conv.cwd = locations[0].workingPath;
        conv.additionalDirs = locations.slice(1).map(loc => loc.workingPath);
        conv.selectedFolderIds = locations.map(loc => loc.folderId).filter((id): id is string => Boolean(id));
      }
    }
    store.notify();
  }

  async function ensureConversationFoldersPersisted(conv: Conversation): Promise<void> {
    if (!conv.projectId || !repo || !chats) return;
    const project = state.projects.find(item => item.id === conv.projectId);
    const folders = project?.folders ?? [];
    if (!project || folders.length === 0) return;
    if (isScopeLocked(conv)) return;
    const scope = resolveFolderScope(
      { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
      folders,
      conv.selectedFolderIds,
    );
    if (!scope.valid || scope.selectedIds.length === 0) {
      throw new Error(scope.error || 'Pilih minimal satu folder proyek sebelum mengirim pesan.');
    }
    await ensureStoredConversation(store, chats, conv);
    await repo.selectChatFolders(conv.id, scope.selectedIds);
    const locations = await repo.getEffectiveChatLocations(conv.id);
    conv.scopeLocations = locations;
    if (locations.length >= 1) {
      conv.cwd = locations[0].workingPath;
      conv.additionalDirs = locations.slice(1).map(loc => loc.workingPath);
      conv.selectedFolderIds = locations.map(loc => loc.folderId).filter((id): id is string => Boolean(id));
    }
  }

  async function startNewChatWithFolders(projectId: string, folderIds: string[]): Promise<Conversation | undefined> {
    const project = state.projects.find(item => item.id === projectId);
    if (!project) return;
    let defaults: ConversationDefaults | undefined;
    try {
      if (projects) defaults = conversationDefaults(await resolveDefaults(projectId));
    } catch {
      defaults = undefined;
    }
    const conv = store.addConversation({ ...defaults, projectId });
    applyScopeToDraft(conv, project, folderIds);
    onAlignModel(conv);
    store.notify();
    void ensureModelsLoaded(conv.activeAgent);
    return conv;
  }

  /** Add a chat with a fixed ID without opening it here; used for chats started from a phone. */
  async function createBackgroundChat(projectId: string | null, id: string): Promise<Conversation> {
    const conv = createConversation({ ...conversationDefaults(await resolveDefaults(projectId)), id, projectId });
    reserveConversationId(conv, id);
    configureFreeChat(conv, id);
    const project = state.projects.find(item => item.id === projectId);
    if (project) applyScopeToDraft(conv, project);
    state.conversations.unshift(conv);
    onAlignModel(conv);
    store.notify();
    return conv;
  }

  /** Remove a background chat whose first message was not accepted. A chat with content is kept. */
  function discardBackgroundChat(conv: Conversation): void {
    if (conv.persisted || !isEmptyDraft(conv) || state.activeConversationId === conv.id) return;
    state.conversations = state.conversations.filter(item => item !== conv);
    store.notify();
  }

  /**
   * Save a change to one chat, then apply the saved result to the in-memory chat.
   * `save` returns the stored row (or null when the chat has no stored row yet).
   */
  function mutateConversation<T>(
    id: string,
    save: (conv: Conversation) => T,
    apply: (conv: Conversation, next: Awaited<T>) => void,
    { propagate = false }: { propagate?: boolean } = {},
  ): Promise<void> | undefined {
    const conv = state.conversations.find(item => item.id === id && !item.archived);
    if (!conv) return;
    const change = (mutations.get(conv)?.catch(() => {}) ?? Promise.resolve()).then(async () => {
      if (conv.archived) {
        if (propagate) throw new Error('Percakapan sudah diarsipkan.');
        return;
      }
      try {
        await conv.creating?.catch(() => {});
        const next = await save(conv) as Awaited<T>;
        listSeq++;
        state.historyError = '';
        apply(conv, next);
        if (state.storageReady) await refreshConversations();
      } catch (error) {
        if (propagate) throw error;
        state.historyError = error instanceof MoveBlockedError
          ? error.message
          : 'Gagal mengubah percakapan. Coba lagi.';
      }
      store.notify();
    });
    mutations.set(conv, change);
    return change;
  }

  /**
   * Attach a CLI session to an empty chat and show its history. Later messages resume that session.
   */
  async function importCliSession(
    conv: Conversation,
    { item, cwd, messages }: {
      item: { id: string, agent: string, title: string },
      cwd: string,
      messages: { role: 'user' | 'assistant', text: string }[],
    },
  ): Promise<boolean> {
    if (!chats || !repo || conv.messages.length || conv.running) return false;
    await ensureStoredConversation(store, requireChats(), conv);
    await requireRepo().importAgentSession({
      conversationId: conv.id, agent: item.agent, sessionId: item.id, folderPath: cwd, title: item.title, messages,
    });
    conv.loaded = false;
    conv.messages = [];
    await loadConversation(conv);
    store.notify();
    return true;
  }

  function inheritedPermission(conv: Conversation): PermissionPreset {
    const project = state.projects.find(item => item.id === conv.projectId);
    return normalizePermission(project?.permission ?? state.globalDefaults?.permission);
  }

  function refreshInheritedPermissions(projectId: string | null = null): void {
    for (const conv of state.conversations) {
      if (!conv.loaded || conv.permissionOverride || (projectId && conv.projectId !== projectId)) continue;
      conv.activePermission = inheritedPermission(conv);
    }
  }

  /**
   * Save the chat's own permission. `null` hands the chat back to the project or global default.
   */
  async function setConversationPermission(conv: Conversation, permission: PermissionPreset | null): Promise<void> {
    // Resolve synchronously so a send immediately after the click uses the selected preset.
    conv.activePermission = permission ? normalizePermission(permission) : inheritedPermission(conv);
    conv.permissionOverride = Boolean(permission);
    store.notify();
    if (conv.persisted && repo) {
      try {
        await repo.updateConversation(conv.id, { permission: conv.permissionOverride ? conv.activePermission : null });
      } catch {
        state.historyError = 'Gagal menyimpan izin chat. Pilihan ini hanya berlaku sampai aplikasi dimuat ulang.';
        store.notify();
      }
    }
  }

  /** Save the commit a chat started from. Chats saved later get it from ensureStoredConversation. */
  function setChatBaseHead(conv: Conversation): Promise<void> {
    if (!conv.persisted || !repo || !conv.chatBaseHead) return Promise.resolve();
    return repo.updateConversation(conv.id, { gitBaseHead: conv.chatBaseHead }).then(() => {}, () => {});
  }

  /** Remember a chat's working folder so it survives a reload. */
  function setConversationFolder(id: string, folderPath: string): Promise<void> {
    const conv = state.conversations.find(item => item.id === id);
    if (!conv?.persisted || !repo) return Promise.resolve();
    return repo.chooseConversationFolder(id, folderPath);
  }

  function renameConversation(id: string, title: string, options?: { propagate: boolean }) {
    const clean = title.trim();
    if (!clean) return;
    return mutateConversation(id, async conv => conv.persisted ? requireChats().rename(conv.id, clean) : null, (conv, row) => {
      conv.title = row?.title ?? clean;
      conv.updatedAt = Math.max(conv.updatedAt, row?.updatedAt ?? Date.now());
      conv.customTitle = true;
    }, options);
  }

  function togglePinConversation(id: string, pinned?: boolean, options?: { propagate: boolean }) {
    return mutateConversation(id, async conv => {
      const target = pinned ?? !conv.pinned;
      const saved = conv.persisted && Boolean(conv.pinned) !== target ? await requireChats().pin(conv.id, target) : null;
      return saved?.pinned ?? target;
    }, (conv, target) => {
      conv.pinned = target;
    }, options);
  }

  const moveBlock = (conv: Conversation): string => moveBlockReason(
    conv, Boolean(conv.running) || hasQueuedWork(conv.id) || store.backgroundWork.hasConversation(conv.id),
  );

  /** The one save path for menu, drag and composer. Stored chats move in a single transaction. */
  function moveConversation(
    id: string, projectId: string | null, { propagate, ...options }: MoveChatOptions & { propagate?: boolean } = {},
  ) {
    return mutateConversation<Promise<MoveResult | undefined>>(id, async conv => {
      if ((conv.projectId ?? null) === projectId) return;
      if (!conv.persisted) {
        if (conv.running || conv.messages.length) throw new MoveBlockedError('Simpan chat sebelum memindahkannya ke proyek.');
        const plan = planTarget(conv, projectId, options);
        const defaults = projects ? conversationDefaults(await resolveDefaults(projectId)) : null;
        return { plan, defaults };
      }
      if (!conv.loaded) {
        await ensureLoaded(conv);
        if (!conv.loaded) throw new MoveBlockedError('Gagal memuat riwayat percakapan sebelum memindahkan folder.');
      }
      const blocked = moveBlock(conv);
      if (blocked) throw new MoveBlockedError(blocked);
      const plan = planTarget(conv, projectId, options);
      // The transaction checks the stored queue and worktree again.
      const row = await requireChats().move(conv.id, plan).catch(error => {
        throw error instanceof ChatMoveError ? new MoveBlockedError(error.message) : error;
      });
      if (!row) throw new Error('Missing conversation');
      // The move is saved; a failed location read only leaves the details for the next load.
      const locations = await repo?.getEffectiveChatLocations?.(conv.id).catch(() => undefined);
      return { plan, row, locations };
    }, (conv, result) => {
      if (!result) return;
      const { plan, row, defaults, locations } = result;
      if (row) {
        applyMove(conv, plan, locations);
        onConversationMoved(conv);
        conv.updatedAt = Math.max(conv.updatedAt, row.updatedAt);
        return;
      }
      if (conv.messages.length || conv.running) return;
      const permission = conv.activePermission;
      applyMove(conv, plan);
      if (plan.ownFolder) configureFreeChat(conv);
      if (!defaults) return;
      const { activeAgent, activeModel, configuredModel, activeEffort, activePermission } = defaults;
      Object.assign(conv, { activeAgent, activeModel, configuredModel, activeEffort,
        activePermission: conv.permissionOverride ? permission : activePermission });
      onAlignModel(conv);
      void ensureModelsLoaded(conv.activeAgent);
    }, { propagate });
  }

  function planTarget(conv: Conversation, projectId: string | null, options: MoveChatOptions = {}): MovePlan {
    try { return planMove(state, home, conv, projectId, options); }
    catch (error) { throw new MoveBlockedError((error as Error).message); }
  }

  /** Folders, permission and blockers of a move, without changing anything. */
  async function previewMove(id: string, projectId: string | null, options: MoveChatOptions = {}) {
    const conv = state.conversations.find(item => item.id === id && !item.archived);
    if (!conv) throw new MoveBlockedError('Chat tidak ditemukan atau sudah diarsipkan.');
    if (conv.persisted && !conv.loaded) await ensureLoaded(conv);
    return { plan: planTarget(conv, projectId, options), blocked: moveBlock(conv) };
  }

  /** Open the next visible chat (or a new one) when the active chat leaves the sidebar. */
  function openNextAfterRemoval(preparedDraft?: Conversation): void {
    const next = getVisibleConversations(state)[0];
    if (next) {
      void openConversation(next.id);
      return;
    }
    navigationSeq++;
    const draft = state.conversations.find(conv => !conv.archived && conv.projectId === null && isEmptyDraft(conv));
    const conv = draft ?? preparedDraft ?? createConversation(conversationDefaults(state.globalDefaults ?? {}));
    if (!draft) {
      configureFreeChat(conv);
      state.conversations.unshift(conv);
    }
    store.selectConversation(conv.id);
    onAlignModel(conv);
    void ensureModelsLoaded(conv.activeAgent);
  }

  function archiveConversation(id: string, options?: { propagate: boolean }) {
    return mutateConversation(id, async conv => {
      const saved = conv.persisted ? await requireChats().archive(conv.id, true) : null;
      try { await onArchiveConversation(conv); } catch { /* Worktree cleanup is best effort. */ }
      return saved;
    }, conv => {
      conv.archived = true;
      if (!conv.running && state.activeConversationId !== conv.id) {
        state.conversations = state.conversations.filter(item => item !== conv);
      }
      if (state.activeConversationId === conv.id) openNextAfterRemoval();
    }, options);
  }

  function ensureDeletable(conv: Conversation): void {
    if (conv.running) {
      throw Object.assign(new Error('Hentikan agen sebelum menghapus percakapan.'), { code: 'EBUSY' });
    }
    if (backgroundWorkFor(store).hasConversation(conv.id)) {
      throw Object.assign(new Error(
        'Hentikan agen atau tunggu tugas latar belakang yang masih memakai folder percakapan ini selesai sebelum menghapus percakapan.',
      ), { code: 'EBUSY' });
    }
  }

  /** Delete only the chat and StasiunAI-owned copies. Failed cleanup stays queued in SQLite. */
  async function deleteConversation(
    id: string,
    beforeDelete: (conversationId: string) => Promise<unknown> = async () => {},
  ): Promise<number> {
    const conv = state.conversations.find(item => item.id === id && !item.archived);
    if (!conv || conv.deleting) throw new Error('Percakapan sudah tidak tersedia.');
    ensureDeletable(conv);
    const preparedDraft = state.activeConversationId === id
      ? createConversation(conversationDefaults(state.globalDefaults ?? {})) : undefined;
    conv.deleting = true;
    store.notify();
    try {
      await mutateConversation(id, async conv => {
        if (!conv.persisted) return;
        await beforeDelete(conv.id);
        await workspace?.beforeDelete(conv.id);
        ensureDeletable(conv);
        if (!await requireChats().delete(conv.id)) throw new Error('Percakapan sudah tidak tersedia.');
      }, conv => {
        conv.archived = true;
        state.conversations = state.conversations.filter(item => item !== conv);
        if (state.activeConversationId === conv.id) openNextAfterRemoval(preparedDraft);
      }, { propagate: true });
    } finally {
      conv.deleting = false;
      store.notify();
    }
    return retryCleanup();
  }

  async function retryCleanup(): Promise<number> {
    try { return await workspace?.retryCleanup() ?? 0; }
    catch { return 1; }
  }

  /**
   * Apply a project's folder and default settings to the active conversation.
   * For unpersisted (new) conversations, also assigns the conversation to that project.
   */
  async function applyProjectToActive(projectId: string): Promise<void> {
    const project = state.projects.find(item => item.id === projectId);
    if (!project) return;
    const conv = store.getActiveConversation();
    if (!conv || conv.running) return;
    if (conv.persisted && (isFreeChat(conv) || (conv.messages.length && conv.projectId !== projectId))) {
      await moveConversation(conv.id, projectId);
      return;
    }
    if (conv.projectId === projectId && isScopeLocked(conv)) return;
    let defaults: Partial<ConversationDefaults>;
    if (projects) {
      defaults = conversationDefaults(await resolveDefaults(projectId));
    } else {
      defaults = {
        cwd: project.path || (project.internalPath ? `${project.internalPath}/workspace` : undefined),
        ...(project.defaultAgent ? { activeAgent: project.defaultAgent } : {}),
        ...(project.defaultModel ? { activeModel: project.defaultModel, configuredModel: true } : {}),
        ...(project.defaultEffort ? { activeEffort: project.defaultEffort } : {}),
        ...(project.permission ? { activePermission: normalizePermission(project.permission) } : {}),
      };
    }
    if (!conv.persisted) {
      conv.projectId = project.id;
      delete conv.freeChatId;
    }
    // The chat's own permission stays when the project changes; only chats that follow defaults take the new one.
    if (conv.permissionOverride) delete defaults.activePermission;
    Object.assign(conv, defaults);
    applyScopeToDraft(conv, project);
    onAlignModel(conv);
    store.notify();
    void ensureModelsLoaded(conv.activeAgent);
  }

  function updateProjectList(project: Project | null | undefined): void {
    if (!project) throw new Error('Proyek tidak ditemukan.');
    const existing = state.projects.find(row => row.id === project.id);
    const merged = project.folders ? project : (existing?.folders ? { ...project, folders: existing.folders } : project);
    const rows = state.projects.filter(row => row.id !== project.id);
    if (!merged.archived) rows.push(merged);
    state.projects = rows.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
      || a.name.localeCompare(b.name, 'id') || a.id.localeCompare(b.id));
    if (!merged.archived) refreshInheritedPermissions(merged.id);
    store.notify();
  }

  async function createProject(input: Parameters<ProjectService['create']>[0]): Promise<string> {
    if (!state.storageReady) throw new Error('Penyimpanan proyek tidak tersedia.');
    const created = await requireProjects().create(input);
    if (!created) throw new Error('Gagal membuat proyek.');
    const folders = await requireProjects().listFolders(created.id).catch(() => []);
    updateProjectList(toProject(created, folders));
    return created.id;
  }

  async function updateProject(id: string, patch: Parameters<ProjectService['update']>[1]): Promise<void> {
    const affectedChats = () => state.conversations.filter(conv => conv.projectId === id && !conv.worktree);
    const currentPath = () => state.projects.find(project => project.id === id)?.path;
    const previousPath = currentPath();
    const updated = await requireProjects().update(id, patch, () => {
      if (patch.path === undefined || patch.path === currentPath()) return;
      if (affectedChats().some(conv => conv.running || hasQueuedWork(conv.id) || store.backgroundWork.hasConversation(conv.id))) {
        throw new Error('Tunggu tugas chat proyek selesai sebelum mengubah folder proyek.');
      }
    });
    const cwd = updated?.path || (updated?.internalPath ? `${updated.internalPath}/workspace` : '');
    if (cwd && updated?.path !== previousPath) {
      for (const conv of affectedChats().filter(isEmptyDraft)) {
        conv.cwd = cwd;
        conv.chatBaseHead = null;
        conv.gitBase = null;
        conv.gitBaseFor = undefined;
      }
    }
    updateProjectList(updated ? toProject(updated) : null);
  }

  async function mutateProjectFolders(id: string, operation: (service: ProjectService, assertIdle: () => void) => Promise<unknown>) {
    const assertIdle = () => {
      if (state.conversations.some(conv => conv.projectId === id
        && (conv.running || hasQueuedWork(conv.id) || store.backgroundWork.hasConversation(conv.id)))) {
        throw new Error('Tunggu tugas chat proyek selesai sebelum mengubah folder.');
      }
    };
    const original = state.projects.find(project => project.id === id);
    await operation(requireProjects(), assertIdle);
    const updated = await requireRepo().getProject(id);
    if (!updated) throw new Error('Proyek tidak ditemukan.');
    const folders = await requireProjects().listFolders(id).catch(() => []);
    const nextProject = toProject(updated, folders);
    const validIds = new Set(folders.map(folder => folder.id));
    for (const conv of state.conversations.filter(conv => conv.projectId === id && !conv.persisted && !conv.worktree && isEmptyDraft(conv))) {
      const allSelected = original?.folders?.every(folder => conv.selectedFolderIds?.includes(folder.id));
      const kept = allSelected ? null : conv.selectedFolderIds?.filter(folderId => validIds.has(folderId));
      applyScopeToDraft(conv, nextProject, kept?.length ? kept : null);
    }
    updateProjectList(nextProject);
    return updated.path;
  }

  const projectFolders = {
    list: (id: string) => requireProjects().listFolders(id),
    inspect: (path: string) => requireProjects().inspectFolder(path),
    openWorkspace: (id: string) => requireProjects().openWorkspace(id),
    add: (id: string, path: string) => mutateProjectFolders(id, service => service.addFolder(id, path)),
    change: (id: string, folderId: string, action: 'primary' | 'detach' | 'reconnect', path?: string) =>
      mutateProjectFolders(id, (service, assertIdle) => service.changeFolder(id, folderId, action, path, assertIdle)),
    checkCloneTools: () => requireProjects().checkCloneTools(),
    listGitHubRepos: (opts?: { owner?: string; limit?: number }) => requireProjects().listGitHubRepos(opts),
    cloneRepo: (request: Parameters<ProjectService['cloneRepo']>[0]) => requireProjects().cloneRepo(request),
  };

  async function deleteProject(id: string): Promise<void> {
    const chats = state.conversations.filter(conv => conv.projectId === id);
    if (chats.some(conv => conv.running || hasQueuedWork(conv.id) || store.backgroundWork.hasConversation(conv.id))) {
      throw new Error('Tunggu tugas chat proyek selesai sebelum menghapus proyek.');
    }
    if (!await requireRepo().deleteProject(id)) throw new Error('Proyek tidak ditemukan.');
    for (const conv of chats) {
      conv.projectId = null;
      if (!conv.persisted) configureFreeChat(conv);
    }
    state.projects = state.projects.filter(project => project.id !== id);
    refreshInheritedPermissions();
    store.notify();
  }

  async function archiveProject(id: string): Promise<void> {
    try {
      const archived = await requireProjects().archive(id, true);
      if (!archived) throw new Error('Proyek tidak ditemukan.');
      updateProjectList(toProject(archived));
    } catch {
      state.historyError = 'Gagal mengarsipkan proyek. Coba lagi.';
      store.notify();
    }
  }

  async function togglePinProject(id: string, pinned: boolean): Promise<void> {
    try {
      const updated = await requireProjects().setPinned(id, pinned);
      if (!updated) throw new Error('Proyek tidak ditemukan.');
      updateProjectList(toProject(updated));
    } catch {
      state.historyError = pinned ? 'Gagal menyematkan proyek. Coba lagi.' : 'Gagal melepas sematan proyek. Coba lagi.';
      store.notify();
    }
  }

  async function saveGlobalDefaults(defaults: GlobalDefaults): Promise<void> {
    if (!state.storageReady) throw new Error('Penyimpanan pengaturan tidak tersedia.');
    await requireRepo().setSetting(DEFAULTS_SETTING, defaults);
    state.globalDefaults = { ...defaults };
    refreshInheritedPermissions();
    store.notify();
  }

  return {
    init, refreshConversations, searchConversations, openConversation, createNewChat, ensureLoaded,
    createBackgroundChat, discardBackgroundChat,
    applyProjectToActive, renameConversation, moveConversation, previewMove, togglePinConversation, archiveConversation, deleteConversation,
    importCliSession, setConversationFolder, setConversationFolders, ensureConversationFoldersPersisted, startNewChatWithFolders,
    setConversationPermission, setChatBaseHead,
    createProject, updateProject, togglePinProject, archiveProject, deleteProject, saveGlobalDefaults, projectFolders,
    storageIssue: () => ({
      code: startupCode, folder, backups: recoveryBackups, message: state.storageError ? recoveryError || startupMessage() : '',
    }),
    recover,
    getChatsService: (): ChatService | null => state.storageReady ? chats : null,
    getRepo: (): Repo | null => state.storageReady ? repo : null,
    getWorkspace: (): WorkspaceFiles | null => state.storageReady ? workspace : null,
    retryCleanup,
  };
}
