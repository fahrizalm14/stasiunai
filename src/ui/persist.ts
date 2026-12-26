import { openStore } from '../core/store/repo.js';
import { createConversationService } from '../core/conversations.js';
import { createProjectService, DEFAULTS_SETTING } from '../core/projects.js';
import { createWorkspaceFiles } from '../core/workspace-files.js';
import { applyWorktree, getVisibleConversations, mapStoredConversation, mapStoredMessage } from './stored-chat.js';
import { ensureStoredConversation } from './turns.js';
import { backgroundWorkFor } from '../core/background-work.js';
import { createConversation, isEmptyDraft, normalizePermission } from './state.js';
import { waitForStorageRetry } from '../core/storage-retry.js';

/** @typedef {import('./state.js').Conversation} Conversation */
/** @typedef {import('./state.js').GlobalDefaults} GlobalDefaults */
/** @typedef {import('./state.js').AgentId} AgentId */
/** @typedef {import('../platform/contract.js').Platform} Platform */

/**
 * Restore agent-switch and compaction dividers after the messages they followed.
 * @param {import('./state.js').ChatMessage[]} messages
 * @param {Array<{id: string, fromAgent: string|null, toAgent: string, toModel: string|null, summary: string, uptoMessageId: string, createdAt: number}>} handoffs
 * @param {Array<{agent: AgentId, lastMessageId: string, summary: string, createdAt: number}>} compactions
 */
function withHistoryDividers(messages, handoffs, compactions) {
  const after = new Map();
  function append(messageId, divider) {
    const list = after.get(messageId) ?? [];
    list.push(divider);
    after.set(messageId, list);
  }
  for (const handoff of [...handoffs].reverse()) {
    append(handoff.uptoMessageId, {
      id: `div-${handoff.id}`, role: 'divider', createdAt: handoff.createdAt,
      fromAgent: handoff.fromAgent, toAgent: handoff.toAgent, toModel: handoff.toModel ?? undefined, summary: handoff.summary,
    });
  }
  for (const { agent, lastMessageId, createdAt, summary } of compactions) {
    const anchor = messages.find(message => message.id === lastMessageId)
      ?? messages.findLast(message => message.createdAt <= createdAt);
    if (anchor) append(anchor.id, {
      id: `div-compact-${agent}`, role: 'divider', kind: 'compact', toAgent: agent, createdAt, summary,
    });
  }
  return messages.flatMap(message => [
    message, ...(after.get(message.id) ?? []).sort((a, b) => a.createdAt - b.createdAt),
  ]);
}

/** @param {GlobalDefaults} [defaults] */
function conversationDefaults(defaults = {}) {
  return {
    activeAgent: defaults.agent ?? 'claude',
    activeModel: defaults.model ?? '',
    configuredModel: Boolean(defaults.model),
    activeEffort: defaults.effort ?? 'medium',
    activePermission: normalizePermission(defaults.permission),
    cwd: defaults.cwd ?? '~',
    remote: Boolean(defaults.remote),
  };
}

/**
 * @param {{
 *   store: ReturnType<typeof import('./state.js').createStore>,
 *   openStoreImpl?: typeof openStore,
 *   createChats?: typeof createConversationService,
 *   createProjects?: typeof createProjectService,
 *   onAlignModel?: (conv: Conversation) => void,
 *   ensureModelsLoaded?: (agent: AgentId) => Promise<void>,
 *   onConversationLoaded?: (conv: Conversation) => Promise<void> | void,
 *   onStorageReady?: (repo: any) => Promise<void> | void,
 *   onArchiveConversation?: (conv: Conversation) => Promise<unknown> | void,
 * }} deps
 */
export function createPersistence({
  store,
  openStoreImpl = openStore,
  createChats = createConversationService,
  createProjects = createProjectService,
  onAlignModel = () => {},
  ensureModelsLoaded = async () => {},
  onConversationLoaded = async () => {},
  onStorageReady = async () => {},
  onArchiveConversation = async () => {},
}) {
  const { state } = store;
  let repo = null;
  let chats = null;
  let projects = null;
  let workspace = null;
  let initialization = null;
  let listSeq = 0;
  let navigationSeq = 0;
  const reads = new WeakMap();
  const mutations = new WeakMap();

  function syncConversationRows(rows) {
    const byId = new Map(state.conversations.map(conv => [conv.id, conv]));
    state.visibleConversationIds = rows.map(row => {
      const existing = byId.get(row.id);
      const conv = mapStoredConversation(row, existing);
      if (!existing) state.conversations.push(conv);
      return conv.id;
    });
  }

  /** @param {Platform} platform */
  function init(platform) {
    if (platform?.kind !== 'bridge' &&
        !(platform?.kind === 'desktop' && state.accessState === 'granted')) return;
    if (initialization || state.storageReady) return initialization;
    state.storageOpening = true;
    state.storageError = '';
    initialization = (async () => {
      for (const delay of [500, 1500, null]) {
        try {
          await initialize(platform);
          return;
        } catch {
          if (delay !== null) await waitForStorageRetry(delay);
        }
      }
      state.storageError = 'Penyimpanan riwayat tidak tersedia. Percakapan berjalan di memori sementara.';
    })().finally(() => {
      initialization = null;
      state.storageOpening = false;
      store.notify();
      void ensureModelsLoaded(store.getActiveConversation().activeAgent);
    });
    store.notify();
    return initialization;
  }

  async function initialize(platform) {
    try {
      const db = await openStoreImpl(platform);
      const chatService = createChats(platform, db);
      const projectService = createProjects(platform, db);
      const [projRows, globalDefaults, resolvedGlobal] = await Promise.all([
        projectService.list({ archived: false }),
        db.getSetting(DEFAULTS_SETTING, null),
        projectService.resolveDefaults(null),
      ]);

      const active = store.getActiveConversation();
      if (!active.persisted && !active.messages.length) {
        Object.assign(active, conversationDefaults(resolvedGlobal));
        onAlignModel(active);
      }
      state.projects = projRows;
      state.globalDefaults = globalDefaults;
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

  async function refreshConversations({ initializing = false } = {}) {
    if (!chats || (!state.storageReady && !initializing)) return;
    const seq = ++listSeq;

    try {
      const rows = await chats.list({ archived: null });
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

  /**
   * Search stored conversations via SQLite FTS for the search modal.
   * @param {string} query
   */
  async function searchConversations(query) {
    const clean = query.trim();
    if (!chats || !state.storageReady || !clean) return [];
    const rows = await chats.list({ archived: false, query: clean });
    // Ensure matched conversations exist in memory so selecting one can open it immediately.
    const byId = new Map(state.conversations.map(conv => [conv.id, conv]));
    for (const row of rows) {
      if (!byId.has(row.id)) {
        state.conversations.push(mapStoredConversation(row));
      }
    }
    return rows;
  }

  async function resolveDefaults(projectId) {
    const defaults = await projects.resolveDefaults(projectId);
    const project = state.projects.find(item => item.id === projectId);
    const globalAgent = state.globalDefaults?.agent ?? 'claude';
    // A global model belongs to the global agent's catalog.
    if (project?.defaultAgent && project.defaultAgent !== globalAgent && !project.defaultModel) {
      return { ...defaults, model: undefined };
    }
    return defaults;
  }

  async function loadConversation(conv) {
    conv.loadError = '';
    store.notify();
    try {
      const [opened, defaults] = await Promise.all([
        chats.open(conv.id), resolveDefaults(conv.projectId),
      ]);
      if (!opened) throw new Error('Missing conversation');
      const messages = withHistoryDividers(opened.messages.map(mapStoredMessage), opened.handoffs ?? [], opened.compactions ?? []);
      const last = messages.findLast(message => message.role === 'assistant');
      Object.assign(conv, conversationDefaults(defaults), {
        messages, sessions: { ...opened.sessions }, lastMessageAgent: last?.agent ?? null, loaded: true,
      });
      applyWorktree(conv, opened.conversation);
      // A permission the chat chose outlives the reload; without one, the project or global default applies.
      conv.permissionOverride = Boolean(opened.conversation?.permission);
      if (conv.permissionOverride) conv.activePermission = normalizePermission(opened.conversation.permission);
      if (last) {
        if (last.agent !== defaults.agent) conv.activeModel = '';
        conv.activeAgent = last.agent;
        conv.activeModel = last.model || conv.activeModel;
        conv.configuredModel = Boolean(conv.activeModel);
        conv.activeEffort = last.effort || conv.activeEffort;
      }
    } catch {
      conv.loadError = 'Gagal membuka riwayat. Pilih percakapan ini lagi untuk mencoba ulang.';
      return;
    }
    try { await onConversationLoaded(conv); } catch { /* Queue decorations are optional. */ }
  }

  /** Load history without selecting the chat, e.g. to run its queued messages in the background. */
  async function ensureLoaded(conv) {
    if (!chats || conv.loaded) return;
    if (!reads.has(conv)) reads.set(conv, loadConversation(conv).finally(() => reads.delete(conv)));
    await reads.get(conv);
    onAlignModel(conv);
  }

  /** @param {string} id */
  async function openConversation(id) {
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

  async function createNewChat(projectId = null) {
    const seq = ++navigationSeq;
    if (initialization && state.storageOpening) await initialization;
    if (seq !== navigationSeq) return;
    const draft = state.conversations.find(conv =>
      !conv.archived && conv.projectId === projectId && isEmptyDraft(conv));
    if (draft) {
      store.selectConversation(draft.id);
      onAlignModel(draft);
      store.notify();
      void ensureModelsLoaded(draft.activeAgent);
      return draft;
    }
    let defaults;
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
    onAlignModel(conv);
    store.notify();
    void ensureModelsLoaded(conv.activeAgent);
    return conv;
  }

  function mutateConversation(id, save, apply, { propagate = false } = {}) {
    const conv = state.conversations.find(item => item.id === id && !item.archived);
    if (!conv) return;
    const change = (mutations.get(conv)?.catch(() => {}) ?? Promise.resolve()).then(async () => {
      if (conv.archived) {
        if (propagate) throw new Error('Percakapan sudah diarsipkan.');
        return;
      }
      try {
        await conv.creating?.catch(() => {});
        const next = await save(conv);
        listSeq++;
        state.historyError = '';
        apply(conv, next);
        if (state.storageReady) await refreshConversations();
      } catch (error) {
        if (propagate) throw error;
        state.historyError = 'Gagal mengubah percakapan. Coba lagi.';
      }
      store.notify();
    });
    mutations.set(conv, change);
    return change;
  }

  /**
   * Attach a CLI session to an empty chat and show its history. Later messages resume that session.
   * @param {Conversation} conv
   * @param {{ item: { id: string, agent: string, title: string }, cwd: string, messages: { role: 'user' | 'assistant', text: string }[] }} imported
   */
  async function importCliSession(conv, { item, cwd, messages }) {
    if (!chats || !repo || conv.messages.length || conv.running) return false;
    await ensureStoredConversation(store, chats, conv);
    await repo.importAgentSession({
      conversationId: conv.id, agent: item.agent, sessionId: item.id, folderPath: cwd, title: item.title, messages,
    });
    conv.loaded = false;
    conv.messages = [];
    await loadConversation(conv);
    store.notify();
    return true;
  }

  function inheritedPermission(conv) {
    const project = state.projects.find(item => item.id === conv.projectId);
    return normalizePermission(project?.permission ?? state.globalDefaults?.permission);
  }

  function refreshInheritedPermissions(projectId = null) {
    for (const conv of state.conversations) {
      if (!conv.loaded || conv.permissionOverride || (projectId && conv.projectId !== projectId)) continue;
      conv.activePermission = inheritedPermission(conv);
    }
  }

  /**
   * Save the chat's own permission. `null` hands the chat back to the project or global default.
   * @param {import('./state.js').Conversation} conv
   * @param {import('./state.js').PermissionPreset | null} permission
   */
  async function setConversationPermission(conv, permission) {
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

  /**
   * Save the commit a chat started from. Chats saved later get it from ensureStoredConversation.
   * @param {import('./state.js').Conversation} conv
   */
  function setChatBaseHead(conv) {
    if (!conv.persisted || !repo || !conv.chatBaseHead) return Promise.resolve();
    return repo.updateConversation(conv.id, { gitBaseHead: conv.chatBaseHead }).catch(() => {});
  }

  /** Remember a chat's working folder so it survives a reload. @param {string} id @param {string} folderPath */
  function setConversationFolder(id, folderPath) {
    const conv = state.conversations.find(item => item.id === id);
    if (!conv?.persisted || !repo) return Promise.resolve();
    return repo.updateConversation(id, { folderPath }).catch(() => {});
  }

  function renameConversation(id, title) {
    const clean = title.trim();
    if (!clean) return;
    return mutateConversation(id, conv => conv.persisted && chats.rename(conv.id, clean), (conv, row) => {
      conv.title = row?.title ?? clean;
      conv.updatedAt = Math.max(conv.updatedAt, row?.updatedAt ?? Date.now());
      conv.customTitle = true;
    });
  }

  function togglePinConversation(id) {
    return mutateConversation(id, conv => conv.persisted && chats.pin(conv.id, !conv.pinned), (conv, row) => {
      conv.pinned = row?.pinned ?? !conv.pinned;
    });
  }

  /** @param {string} id @param {string} projectId */
  function moveConversation(id, projectId) {
    return mutateConversation(id, async conv => {
      if (conv.projectId === projectId) return;
      if (!state.projects.some(project => project.id === projectId)) throw new Error('Missing project');
      if (!conv.persisted) {
        const defaults = !conv.messages.length && !conv.running && projects
          ? conversationDefaults(await resolveDefaults(projectId))
          : null;
        return { defaults };
      }
      const row = await chats.move(conv.id, projectId);
      if (!row) throw new Error('Missing conversation');
      return { row };
    }, (conv, result) => {
      if (!result) return;
      conv.projectId = projectId;
      if (result.defaults && !conv.messages.length && !conv.running) {
        if (conv.permissionOverride) delete result.defaults.activePermission;
        Object.assign(conv, result.defaults);
        onAlignModel(conv);
        void ensureModelsLoaded(conv.activeAgent);
      }
      if (result.row && !conv.permissionOverride) conv.activePermission = inheritedPermission(conv);
      if (result.row) conv.updatedAt = Math.max(conv.updatedAt, result.row.updatedAt);
    });
  }

  /** Open the next visible chat (or a new one) when the active chat leaves the sidebar. */
  function openNextAfterRemoval(preparedDraft) {
    const next = getVisibleConversations(state)[0];
    if (next) {
      void openConversation(next.id);
      return;
    }
    navigationSeq++;
    const draft = state.conversations.find(conv => !conv.archived && conv.projectId === null && isEmptyDraft(conv));
    const conv = draft ?? preparedDraft ?? createConversation(conversationDefaults(state.globalDefaults ?? {}));
    if (!draft) state.conversations.unshift(conv);
    store.selectConversation(conv.id);
    onAlignModel(conv);
    void ensureModelsLoaded(conv.activeAgent);
  }

  function archiveConversation(id) {
    return mutateConversation(id, async conv => {
      const saved = conv.persisted && await chats.archive(conv.id, true);
      try { await onArchiveConversation(conv); } catch { /* Worktree cleanup is best effort. */ }
      return saved;
    }, conv => {
      conv.archived = true;
      if (!conv.running && state.activeConversationId !== conv.id) {
        state.conversations = state.conversations.filter(item => item !== conv);
      }
      if (state.activeConversationId === conv.id) openNextAfterRemoval();
    });
  }

  /** @param {Conversation} conv */
  function ensureDeletable(conv) {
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
  async function deleteConversation(id, beforeDelete = /** @type {(conversationId: string) => Promise<unknown>} */ (async () => {})) {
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
        if (!await chats.delete(conv.id)) throw new Error('Percakapan sudah tidak tersedia.');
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

  async function retryCleanup() {
    try { return await workspace?.retryCleanup() ?? 0; }
    catch { return 1; }
  }

  /**
   * Apply a project's folder and default settings to the active conversation.
   * For unpersisted (new) conversations, also assigns the conversation to that project.
   * @param {string} projectId
   */
  async function applyProjectToActive(projectId) {
    const project = state.projects.find(item => item.id === projectId);
    if (!project) return;
    const conv = store.getActiveConversation();
    if (!conv || conv.running) return;
    let defaults;
    if (projects) {
      defaults = conversationDefaults(await resolveDefaults(projectId));
    } else {
      defaults = {
        cwd: project.path || '~',
        ...(project.defaultAgent ? { activeAgent: project.defaultAgent } : {}),
        ...(project.defaultModel ? { activeModel: project.defaultModel, configuredModel: true } : {}),
        ...(project.defaultEffort ? { activeEffort: project.defaultEffort } : {}),
        ...(project.permission ? { activePermission: normalizePermission(project.permission) } : {}),
        remote: Boolean(project.remote),
      };
    }
    if (!conv.persisted) conv.projectId = project.id;
    // The chat's own permission stays when the project changes; only chats that follow defaults take the new one.
    if (conv.permissionOverride) delete defaults.activePermission;
    Object.assign(conv, defaults);
    onAlignModel(conv);
    store.notify();
    void ensureModelsLoaded(conv.activeAgent);
  }

  function updateProjectList(project) {
    if (!project) throw new Error('Proyek tidak ditemukan.');
    const rows = state.projects.filter(row => row.id !== project.id);
    if (!project.archived) rows.push(project);
    state.projects = rows.sort((a, b) => a.name.localeCompare(b.name, 'id') || a.id.localeCompare(b.id));
    if (!project.archived) refreshInheritedPermissions(project.id);
    store.notify();
  }

  async function createProject(input) {
    if (!state.storageReady) throw new Error('Penyimpanan proyek tidak tersedia.');
    updateProjectList(await projects.create(input));
  }

  async function updateProject(id, patch) {
    updateProjectList(await projects.update(id, patch));
  }

  async function archiveProject(id) {
    try {
      const archived = await projects.archive(id, true);
      if (!archived) throw new Error('Proyek tidak ditemukan.');
      updateProjectList(archived);
    } catch {
      state.historyError = 'Gagal mengarsipkan proyek. Coba lagi.';
      store.notify();
    }
  }

  /** @param {GlobalDefaults} defaults */
  async function saveGlobalDefaults(defaults) {
    if (!state.storageReady) throw new Error('Penyimpanan pengaturan tidak tersedia.');
    await repo.setSetting(DEFAULTS_SETTING, defaults);
    state.globalDefaults = { ...defaults };
    refreshInheritedPermissions();
    store.notify();
  }

  return {
    init, refreshConversations, searchConversations, openConversation, createNewChat, ensureLoaded,
    applyProjectToActive, renameConversation, moveConversation, togglePinConversation, archiveConversation, deleteConversation,
    importCliSession, setConversationFolder, setConversationPermission, setChatBaseHead,
    createProject, updateProject, archiveProject, saveGlobalDefaults,
    getChatsService: () => state.storageReady ? chats : null,
    getRepo: () => state.storageReady ? repo : null,
    getWorkspace: () => state.storageReady ? workspace : null,
    retryCleanup,
  };
}
