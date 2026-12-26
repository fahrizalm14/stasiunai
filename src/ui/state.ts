// Application state for StasiunAI UI (in-memory view model synced with SQLite store when active).

import { createBackgroundWork } from '../core/background-work.js';
import { runUiUpdate } from './ui-update.js';

/**
 * @typedef {'claude'|'codex'|'agy'} AgentId
 * @typedef {'low'|'medium'|'high'|'max'} EffortLevel
 * @typedef {'read-only'|'edit'|'ask'} PermissionPreset
 *
 * @typedef {Object} Project
 * @property {string} id
 * @property {string} name
 * @property {string} path
 * @property {boolean} remote
 * @property {boolean} archived
 * @property {AgentId | null} defaultAgent
 * @property {string | null} defaultModel
 * @property {EffortLevel | null} defaultEffort
 * @property {PermissionPreset | null} permission
 * @property {'ask'|'auto'} [worktreePolicy]
 * @property {boolean} [worktreeCarryChanges]
 * @property {string | null} [setupCommand]
 * @property {number} createdAt
 * @property {number} updatedAt
 *
 * @typedef {Object} GlobalDefaults
 * @property {AgentId} [agent]
 * @property {string} [model]
 * @property {EffortLevel} [effort]
 * @property {PermissionPreset} [permission]
 * @property {string} [cwd]
 * @property {boolean} [remote]
 *
 * @typedef {Object} AgentStep
 * @property {string} id
 * @property {'tool'|'command'|'file'|'plan'|'thinking'|'input'} kind
 * @property {string} title
 * @property {string} detail
 * @property {string} state
 * @property {number} [textOffset] Character offset in the assistant text when the step started.
 * @property {boolean} [output] File registered after the assistant finished its reply.
 * @property {boolean} [background] Work continues independently of the current turn.
 * @property {boolean} [backgroundInterrupted] The process closed without reporting the task outcome.
 * @property {string} [key] Adapter identity that later updates use to match the step.
 * @property {import('../core/step-info.js').StepInfo} [info] Structured metadata for summaries, diffs and todos.
 *
 * @typedef {Object} ChatMessage
 * @property {string} id
 * @property {string} [storedId] SQLite id while the streaming view keeps its local id.
 * @property {'user'|'assistant'|'divider'} role
 * @property {number} createdAt
 * @property {string} [text]
 * @property {number} [answerOffset]
 * @property {AgentId} [agent]
 * @property {string} [model]
 * @property {EffortLevel} [effort]
 * @property {AgentStep[]} [steps]
 * @property {{ inputTokens?: number, outputTokens?: number } | null} [usage]
 * @property {{ agent?: string, resetsAt?: string|null, utilization?: number|null, status?: string|null } | null} [limit]
 * @property {{ code?: string, message: string } | null} [error]
 * @property {string[]} [notes]
 * @property {'streaming'|'done'|'stopped'|'error'|'interrupted'|'superseded'} [status]
 * @property {Array<{tool: string, path?: string, write: boolean, key?: string, web?: boolean}>} [denials] Permission refusals reported by the CLI.
 * @property {Array<{id: string, tool: string, path?: string, detail?: string, write: boolean}>} [approvals] Pending permission requests.
 * @property {import('../core/permission-block.js').PermissionBlock} [blocked]
 * @property {import('./turn-outcome.js').MessageQuestion} [question]
 * @property {boolean} [managedArtifacts] Use the chat output folder for this turn's deliverables.
 * @property {number} [appActionStart] Start of a structured action in the raw answer.
 * @property {string} [appActionError]
 * @property {{action: 'add'|'edit'|'remove', scope: 'session'|'project'|'global', status: string,
 *   target?: string, previous?: string, text?: string, projectId?: string}} [memoryAction]
 * @property {string} [interruptedTaskId] Queue row of a turn cut off by a reload.
 * @property {'preparing'|'waiting'|'working'} [activity] Transient UI phase while a turn is streaming.
 * @property {number} [startedAt]
 * @property {number} [durationMs]
 * @property {{canRetry: boolean}} [networkIssue]
 * @property {{canRetry: boolean, auto?: boolean}} [mcpIssue] Plan asked to load MCP; offers a retry like networkIssue.
 * @property {(import('../core/agents/common.js').AgentOptions & {agent: AgentId})} [retryContext]
 * @property {boolean} [retryNeedsConfirmation] Legacy retry context inferred without saved folder or queue row.
 * @property {AgentId} [fromAgent]
 * @property {'compact'} [kind] Compaction divider.
 * @property {AgentId} [toAgent]
 * @property {string} [toModel]
 * @property {string} [summary] Handoff summary shown inside an agent-switch divider.
 *
 * @typedef {Object} Conversation
 * @property {boolean} [deleting]
 * @property {string} id
 * @property {string | null} projectId
 * @property {string} title
 * @property {boolean} pinned
 * @property {boolean} archived
 * @property {boolean} remote
 * @property {boolean} persisted
 * @property {boolean} [configuredModel]
 * @property {boolean} [customTitle]
 * @property {boolean} [localHistory]
 * @property {Promise<void>} [creating]
 * @property {string} [loadError]
 * @property {boolean} loaded
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string} cwd
 * @property {AgentId} activeAgent
 * @property {string} activeModel
 * @property {EffortLevel} activeEffort
 * @property {PermissionPreset} activePermission
 * @property {boolean} permissionOverride True when the chat keeps its own permission instead of the default.
 * @property {AgentId | null} lastMessageAgent
 * @property {Partial<Record<AgentId, string>>} sessions
 * @property {ChatMessage[]} messages
 * @property {boolean} running
 * @property {{path: string, base: string, repo: string} | null} [worktree] Per-chat Git worktree.
 * @property {boolean} [worktreeMissing] The worktree folder is gone; the queue waits for recovery.
 * @property {boolean} [worktreeSnapshot] A saved snapshot can restore the missing worktree's changes.
 * @property {'project'|'worktree'} [workdirMode] Choice for a draft chat in a Git project.
 * @property {{root: string, head: string, label: string} | null} [gitBase] Base commit offered for a new worktree.
 * @property {string} [gitBaseFor] Working folder that gitBase was looked up for.
 * @property {string | null} [chatBaseHead] Commit the chat started from (set at its first message, saved with the chat).
 * @property {AgentStep[]} [pendingSteps] Work steps prepended to the chat's next turn (e.g. worktree setup).
 */

let idCounter = 1;

/**
 * Generate a short unique local ID.
 * @param {string} prefix
 * @returns {string}
 */
export function nextId(prefix) {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

/**
 * Read saved theme preference from localStorage safely.
 * @returns {''|'light'|'dark'}
 */
function readSavedTheme() {
  try {
    const val = localStorage.getItem('stasiunai:theme');
    if (val === 'light' || val === 'dark') return val;
  } catch {
    // Ignore storage errors in restricted frames.
  }
  return '';
}

/**
 * Plan ("read-only"), Tanya ("ask") and Auto ("edit") exist. Stored values from the retired "full" preset, and
 * anything missing or unknown, resolve to Auto so no old setting silently grants full access.
 * @param {string | null | undefined} value
 * @returns {PermissionPreset}
 */
export function normalizePermission(value) {
  if (value === 'read-only' || value === 'ask') return value;
  return 'edit';
}

/**
 * Create a new blank conversation object.
 * @param {Partial<Conversation>} [defaults]
 * @returns {Conversation}
 */
export function createConversation(defaults = {}) {
  const now = Date.now();
  return {
    id: defaults.id || nextId('conv'),
    projectId: defaults.projectId ?? null,
    title: defaults.title || 'Percakapan baru',
    pinned: Boolean(defaults.pinned),
    archived: Boolean(defaults.archived),
    remote: Boolean(defaults.remote),
    persisted: Boolean(defaults.persisted),
    loaded: defaults.loaded ?? true,
    createdAt: defaults.createdAt ?? now,
    updatedAt: defaults.updatedAt ?? now,
    cwd: defaults.cwd || '~',
    activeAgent: defaults.activeAgent || 'claude',
    activeModel: defaults.activeModel || '',
    configuredModel: Boolean(defaults.configuredModel),
    activeEffort: defaults.activeEffort || 'medium',
    activePermission: normalizePermission(defaults.activePermission),
    permissionOverride: Boolean(defaults.permissionOverride),
    lastMessageAgent: defaults.lastMessageAgent ?? null,
    chatBaseHead: defaults.chatBaseHead ?? null,
    sessions: defaults.sessions ? { ...defaults.sessions } : {},
    messages: defaults.messages ? [...defaults.messages] : [],
    running: Boolean(defaults.running),
  };
}

/**
 * Create the in-memory store with simple listener subscriptions.
 */
/**
 * An unsent new chat: never saved, no messages, nothing running.
 * @param {Conversation} conv
 */
export function isEmptyDraft(conv) {
  return !conv.persisted && !conv.messages.length && !conv.running && !conv.localHistory && !conv.creating;
}

export function createStore() {
  const initialConv = createConversation();
  const backgroundWork = createBackgroundWork();

  const state = {
    /** @type {'loading'|'desktop'|'bridge'|'fake'|'demo'|'install'|'unavailable'} */
    platformMode: 'loading',
    /** @type {'available'|'installed'|'unavailable'} */
    installState: 'unavailable',
    /** @type {'unknown'|'granted'|'prompt'|'denied'|'unavailable'} */
    accessState: 'unknown',
    /** @type {''|'light'|'dark'} */
    theme: readSavedTheme(),
    storageReady: false,
    storageOpening: false,
    restoringQueue: false,
    historyError: '',
    storageError: '',
    /** @type {GlobalDefaults | null} */
    globalDefaults: null,
    /** @type {Project[]} */
    projects: [],
    /** @type {Conversation[]} */
    conversations: [initialConv],
    /** @type {string[] | null} */
    visibleConversationIds: null,
    archivedConversationRows: [],
    activeConversationId: initialConv.id,
    /** @type {Record<AgentId, import('./agents.js').ModelInfo[]>} */
    modelsByAgent: {
      claude: [],
      codex: [],
      agy: [],
    },
    defaultModels: { claude: '', codex: '', agy: '' },
    /** @type {Record<AgentId, boolean>} */
    loadingModels: {
      claude: false,
      codex: false,
      agy: false,
    },
    modelErrors: { claude: false, codex: false, agy: false },
  };

  /** @typedef {{ scope?: string, conversation?: Conversation, message?: ChatMessage, stepsChanged?: boolean,
   *   planChanged?: boolean, artifactsChanged?: boolean, approvalsChanged?: boolean }} TurnUpdate */
  /** @type {Set<(update?: TurnUpdate) => void>} */
  const listeners = new Set();

  /** @param {TurnUpdate} [update] */
  function notify(update) {
    for (const fn of listeners) runUiUpdate('state subscriber', () => fn(update));
  }

  /** @param {(update?: TurnUpdate) => void} fn */
  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function pruneArchived() {
    state.conversations = state.conversations.filter(conv =>
      !conv.archived || conv.running || conv.id === state.activeConversationId);
  }

  /** @returns {Conversation} */
  function getActiveConversation() {
    const found = state.conversations.find((c) => c.id === state.activeConversationId);
    if (found) return found;
    return state.conversations[0];
  }

  /** @param {''|'light'|'dark'} theme */
  function setTheme(theme) {
    state.theme = theme;
    try {
      if (theme) localStorage.setItem('stasiunai:theme', theme);
      else localStorage.removeItem('stasiunai:theme');
    } catch {
      // Ignore storage errors.
    }
    notify();
  }

  /**
   * Add a new conversation inheriting provided or current defaults and select it.
   * @param {Partial<Conversation>} [defaults]
   * @returns {Conversation}
   */
  function addConversation(defaults = {}) {
    const current = getActiveConversation();
    const conv = createConversation({
      projectId: defaults.projectId ?? null,
      cwd: defaults.cwd ?? current?.cwd ?? '~',
      activeAgent: defaults.activeAgent ?? current?.activeAgent ?? 'claude',
      activeModel: defaults.activeModel !== undefined ? defaults.activeModel : (current?.activeModel || ''),
      configuredModel: defaults.configuredModel ?? (defaults.activeModel === undefined && current?.configuredModel),
      activeEffort: defaults.activeEffort ?? current?.activeEffort ?? 'medium',
      activePermission: normalizePermission(defaults.activePermission ?? current?.activePermission),
      remote: defaults.remote ?? false,
      persisted: false,
      loaded: true,
    });
    state.conversations.unshift(conv);
    state.activeConversationId = conv.id;
    // Keep unsent chats reachable when returning to their project's composer.
    pruneArchived();
    notify();
    return conv;
  }

  /** @param {string} id */
  function selectConversation(id) {
    if (state.activeConversationId === id) return;
    if (state.conversations.some((c) => c.id === id)) {
      state.activeConversationId = id;
      pruneArchived();
      notify();
    }
  }

  /** @returns {number} */
  function countRunning() {
    return state.conversations.filter((c) => c.running).length;
  }

  return {
    state,
    notify,
    subscribe,
    getActiveConversation,
    setTheme,
    addConversation,
    selectConversation,
    countRunning,
    backgroundWork,
    hasBackgroundWork: () => backgroundWork.size > 0,
  };
}

export function canSend({ platformMode, accessState, storageOpening }) {
  if (storageOpening) return false;
  return platformMode === 'desktop' ? accessState === 'granted'
    : ['bridge', 'fake', 'demo'].includes(platformMode);
}

/** @param {ReturnType<typeof createStore>['state']} state
 * @param {Conversation} conv */
export function selectedModel(state, conv) {
  const models = state.modelsByAgent[conv.activeAgent];
  return models.find(model => model.id === conv.activeModel) ??
    models.find(model => Object.values(model.variants ?? {}).includes(conv.activeModel)) ??
    (conv.configuredModel && conv.activeModel
      ? { id: conv.activeModel, label: conv.activeModel, efforts: [conv.activeEffort] }
      : undefined);
}

/** @param {ReturnType<typeof createStore>['state']} state
 * @param {Conversation} conv */
export function canSendTurn(state, conv) {
  const model = selectedModel(state, conv);
  return conv.loaded && !conv.archived && !conv.deleting && !state.restoringQueue && canSend(state) && !state.loadingModels[conv.activeAgent] && Boolean(model &&
    (!model.efforts.length || model.efforts.includes(conv.activeEffort)));
}
