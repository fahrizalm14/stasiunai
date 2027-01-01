// Application state for StasiunAI UI (in-memory view model synced with SQLite store when active).

import { createBackgroundWork } from '../core/background-work.js';
import { runUiUpdate } from './ui-update.js';
import type { AgentId, AppSnapshot, SandboxExit, StepInfo } from '../core/types.js';
import type { Effort } from '../core/agents/models.js';
import type { ChatWorkingLocation, ConversationRecord, ProjectFolderRecord } from '../core/store/records.js';
import type { AccessState } from '../platform/contract.js';
import type { Denial, PermissionBlock } from '../core/permission-block.js';
import type { WorktreeGroupFailureState, WorktreeGroupMemberHealth } from '../core/worktree-group.js';
import type { MessageQuestion } from './turn-outcome.js';
import type { AgentOptions } from '../core/agents/common.js';
import type { ModelInfo } from './agents.js';

export type { AgentId };

export type EffortLevel = Effort;

export type PermissionPreset = 'read-only'|'edit'|'ask';

export interface Project {
  id: string;
  name: string;
  path: string;
  internalPath?: string | null;
  /** Pinned projects are listed first in the sidebar. */
  pinned?: boolean;
  archived: boolean;
  defaultAgent: AgentId | null;
  defaultModel: string | null;
  defaultEffort: EffortLevel | null;
  permission: PermissionPreset | null;
  worktreePolicy?: 'ask'|'auto';
  worktreeCarryChanges?: boolean;
  setupCommand?: string | null;
  folders?: ProjectFolderRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface GlobalDefaults {
  agent?: AgentId;
  model?: string;
  effort?: EffortLevel;
  permission?: PermissionPreset;
  cwd?: string;
}

export interface AgentStep {
  id: string;
  kind: 'tool'|'command'|'file'|'plan'|'thinking'|'input';
  title: string;
  detail: string;
  state: string;
  /** Character offset in the assistant text when the step started. */
  textOffset?: number;
  /** File registered after the assistant finished its reply. */
  output?: boolean;
  /** Work continues independently of the current turn. */
  background?: boolean;
  /** The process closed without reporting the task outcome. */
  backgroundInterrupted?: boolean;
  /** Adapter identity that later updates use to match the step. */
  key?: string;
  /** Structured metadata for summaries, diffs and todos. */
  info?: StepInfo;
  /** Stored interactive view of a finished MCP call. */
  app?: AppSnapshot;
}

/** A refused tool call; `web` marks a refused web lookup. */
export type MessageDenial = Denial & { web?: boolean };

export interface ChatMessage {
  id: string;
  /** SQLite id while the streaming view keeps its local id. */
  storedId?: string;
  role: 'user'|'assistant'|'divider';
  createdAt: number;
  text?: string;
  answerOffset?: number;
  agent?: AgentId;
  model?: string;
  effort?: EffortLevel;
  steps?: AgentStep[];
  usage?: { inputTokens?: number, outputTokens?: number } | null;
  limit?: { agent?: string, resetsAt?: string|null, utilization?: number|null, status?: string|null } | null;
  error?: { code?: string, message: string } | null;
  notes?: string[];
  savePending?: boolean;
  status?: 'streaming'|'done'|'stopped'|'error'|'interrupted'|'superseded';
  /** Permission refusals reported by the CLI. */
  denials?: MessageDenial[];
  /** Pending permission requests. */
  approvals?: Array<{id: string, tool: string, path?: string, detail?: string, write: boolean, sandboxExit?: SandboxExit}>;
  blocked?: PermissionBlock;
  question?: MessageQuestion;
  /** Use the chat output folder for this turn's deliverables. */
  managedArtifacts?: boolean;
  /** Start of a structured action in the raw answer. */
  appActionStart?: number;
  appActionError?: string;
  memoryAction?: {action: 'add'|'edit'|'remove', scope: 'session'|'project'|'global', status: string, target?: string, previous?: string, text?: string, projectId?: string};
  /** Queue row of a turn cut off by a reload. */
  interruptedTaskId?: string;
  /** Transient UI phase while a turn is streaming. */
  activity?: 'preparing'|'waiting'|'working';
  /** Transient flag shown when the CLI sends no events for several minutes. */
  stalled?: boolean;
  startedAt?: number;
  durationMs?: number;
  networkIssue?: {canRetry: boolean};
  /** Plan asked to load MCP; offers a retry like networkIssue. */
  mcpIssue?: {canRetry: boolean, auto?: boolean};
  retryContext?: AgentOptions & { agent: AgentId; files?: string[] };
  /** A remote snapshot advertises that the host accepts retry for this message. */
  canRetryRemotely?: true;
  /** Legacy retry context inferred without saved folder or queue row. */
  retryNeedsConfirmation?: boolean;
  fromAgent?: AgentId;
  /** Compaction divider. */
  kind?: 'compact';
  toAgent?: AgentId;
  toModel?: string;
  /** Handoff summary shown inside an agent-switch divider. */
  summary?: string;
}

export interface Conversation {
  deleting?: boolean;
  id: string;
  projectId: string | null;
  title: string;
  pinned: boolean;
  archived: boolean;
  persisted: boolean;
  configuredModel?: boolean;
  customTitle?: boolean;
  localHistory?: boolean;
  creating?: Promise<void>;
  loadError?: string;
  loaded: boolean;
  createdAt: number;
  updatedAt: number;
  freeChatId?: string;
  cwd: string;
  /** Additional working directories for multi-folder local chats. */
  additionalDirs?: string[];
  /** Selected project folder IDs for this chat's working scope. */
  selectedFolderIds?: string[];
  /** Persisted chat_folders locations loaded from SQLite. */
  scopeLocations?: ChatWorkingLocation[];
  activeAgent: AgentId;
  activeModel: string;
  activeEffort: EffortLevel;
  activePermission: PermissionPreset;
  /** True when the chat keeps its own permission instead of the default. */
  permissionOverride: boolean;
  lastMessageAgent: AgentId | null;
  sessions: Partial<Record<AgentId, string>>;
  messages: ChatMessage[];
  running: boolean;
  /** True when a turn finished while this chat was not in view. */
  unreadDone?: boolean;
  /** Per-chat Git worktree. */
  worktree?: {path: string, base: string, repo: string, origin?: string} | null;
  /** The worktree folder is gone; the queue waits for recovery. */
  worktreeMissing?: boolean;
  /** A saved snapshot can restore the missing worktree's changes. */
  worktreeSnapshot?: boolean;
  /** Per-member health when a multi-repo worktree group has one or more missing members. */
  worktreeMissingMembers?: WorktreeGroupMemberHealth[];
  /** Persisted partial-failure state from a multi-repo worktree group creation for post-restart recovery. */
  worktreeGroupFailure?: WorktreeGroupFailureState | null;
  /** Choice for a draft chat in a Git project. */
  workdirMode?: 'project'|'worktree';
  /** Base commit offered for a new worktree. */
  gitBase?: {root: string, head: string, label: string} | null;
  /** Selected paths with a Git commit, in working directory order. */
  worktreeGitPaths?: string[];
  /** Working folder that gitBase was looked up for. */
  gitBaseFor?: string;
  /** Commit the chat started from (set at its first message, saved with the chat). */
  chatBaseHead?: string | null;
  /** Work steps prepended to the chat's next turn (e.g. worktree setup). */
  pendingSteps?: AgentStep[];
}

/** What a streaming turn changed, so subscribers can skip a full render. */
export interface TurnUpdate {
  scope?: string;
  conversation?: Conversation;
  message?: ChatMessage;
  stepsChanged?: boolean;
  planChanged?: boolean;
  artifactsChanged?: boolean;
  approvalsChanged?: boolean;
}

/** Everything the UI renders from; mutated in place and announced through `notify`. */
export interface AppState {
  platformMode: 'loading' | 'desktop' | 'tauri' | 'bridge' | 'fake' | 'demo' | 'install' | 'unavailable';
  installState: 'available' | 'installed' | 'unavailable';
  accessState: AccessState | 'unknown';
  theme: '' | 'light' | 'dark';
  storageReady: boolean;
  storageOpening: boolean;
  restoringQueue: boolean;
  /** The opening screen of the Tauri app also waits for the model lists. */
  preloadingModels: boolean;
  historyError: string;
  storageError: string;
  globalDefaults: GlobalDefaults | null;
  projects: Project[];
  conversations: Conversation[];
  visibleConversationIds: string[] | null;
  /** Stored rows of archived chats; a chat is only opened from its row on demand. */
  archivedConversationRows: ConversationRecord[];
  activeConversationId: string;
  modelsByAgent: Record<AgentId, ModelInfo[]>;
  defaultModels: Record<AgentId, string>;
  loadingModels: Record<AgentId, boolean>;
  modelErrors: Record<AgentId, boolean>;
  /** True when the agent's CLI was not found (ECLIMISSING); its model list is then unavailable. */
  missingClis: Record<AgentId, boolean>;
}

export type Store = ReturnType<typeof createStore>;

let idCounter = 1;

/** Generate a short unique local ID. */
export function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

/** Read saved theme preference from localStorage safely. */
function readSavedTheme(): ''|'light'|'dark' {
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
 */
export function normalizePermission(value: string | null | undefined): PermissionPreset {
  if (value === 'read-only' || value === 'ask') return value;
  return 'edit';
}

/** Create a new blank conversation object. */
export function createConversation(defaults: Partial<Conversation> = {}): Conversation {
  const now = Date.now();
  return {
    id: defaults.id || nextId('conv'),
    projectId: defaults.projectId ?? null,
    title: defaults.title || 'Percakapan baru',
    pinned: Boolean(defaults.pinned),
    archived: Boolean(defaults.archived),
    persisted: Boolean(defaults.persisted),
    loaded: defaults.loaded ?? true,
    createdAt: defaults.createdAt ?? now,
    updatedAt: defaults.updatedAt ?? now,
    cwd: defaults.cwd || '~',
    ...(defaults.additionalDirs !== undefined ? { additionalDirs: [...defaults.additionalDirs] } : {}),
    ...(defaults.selectedFolderIds !== undefined ? { selectedFolderIds: [...defaults.selectedFolderIds] } : {}),
    ...(defaults.scopeLocations !== undefined ? { scopeLocations: [...defaults.scopeLocations] } : {}),
    ...(defaults.gitBase !== undefined ? { gitBase: defaults.gitBase } : {}),
    ...(defaults.workdirMode !== undefined ? { workdirMode: defaults.workdirMode } : {}),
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

/** An unsent new chat: never saved, no messages, nothing running. */
export function isEmptyDraft(conv: Conversation) {
  return !conv.persisted && !conv.messages.length && !conv.running && !conv.localHistory && !conv.creating;
}

/** Create the in-memory store with simple listener subscriptions. */
export function createStore() {
  const initialConv = createConversation();
  const backgroundWork = createBackgroundWork();

  const state: AppState = {
    platformMode: 'loading',
    installState: 'unavailable',
    accessState: 'unknown',
    theme: readSavedTheme(),
    storageReady: false,
    storageOpening: false,
    restoringQueue: false,
    preloadingModels: false,
    historyError: '',
    storageError: '',
    globalDefaults: null,
    projects: [],
    conversations: [initialConv],
    visibleConversationIds: null,
    archivedConversationRows: [],
    activeConversationId: initialConv.id,
    modelsByAgent: {
      claude: [],
      codex: [],
      agy: [],
    },
    defaultModels: { claude: '', codex: '', agy: '' },
    loadingModels: {
      claude: false,
      codex: false,
      agy: false,
    },
    modelErrors: { claude: false, codex: false, agy: false },
    missingClis: { claude: false, codex: false, agy: false },
  };

  const listeners: Set<(update?: TurnUpdate) => void> = new Set();

  function notify(update?: TurnUpdate) {
    for (const fn of listeners) runUiUpdate('state subscriber', () => fn(update));
  }

  function subscribe(fn: (update?: TurnUpdate) => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function pruneArchived() {
    state.conversations = state.conversations.filter(conv =>
      !conv.archived || conv.running || conv.id === state.activeConversationId);
  }

  function getActiveConversation(): Conversation {
    const found = state.conversations.find((c) => c.id === state.activeConversationId);
    if (found) return found;
    return state.conversations[0];
  }

  function setTheme(theme: ''|'light'|'dark') {
    state.theme = theme;
    try {
      if (theme) localStorage.setItem('stasiunai:theme', theme);
      else localStorage.removeItem('stasiunai:theme');
    } catch {
      // Ignore storage errors.
    }
    notify();
  }

  /** Add a new conversation inheriting provided or current defaults and select it. */
  function addConversation(defaults: Partial<Conversation> = {}): Conversation {
    const current = getActiveConversation();
    const conv = createConversation({
      projectId: defaults.projectId ?? null,
      cwd: defaults.cwd ?? current?.cwd ?? '~',
      activeAgent: defaults.activeAgent ?? current?.activeAgent ?? 'claude',
      activeModel: defaults.activeModel !== undefined ? defaults.activeModel : (current?.activeModel || ''),
      configuredModel: defaults.configuredModel ?? (defaults.activeModel === undefined && current?.configuredModel),
      activeEffort: defaults.activeEffort ?? current?.activeEffort ?? 'medium',
      activePermission: normalizePermission(defaults.activePermission ?? current?.activePermission),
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

  function selectConversation(id: string) {
    const target = state.conversations.find((c) => c.id === id);
    if (!target) return;
    const clearedUnread = Boolean(target.unreadDone);
    if (clearedUnread) target.unreadDone = false;
    if (state.activeConversationId === id) {
      if (clearedUnread) notify();
      return;
    }
    state.activeConversationId = id;
    pruneArchived();
    notify();
  }

  function countRunning(): number {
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

export function canSend({ platformMode, accessState, storageOpening }: Pick<AppState, 'platformMode' | 'accessState' | 'storageOpening'>): boolean {
  if (storageOpening) return false;
  return platformMode === 'desktop' ? accessState === 'granted'
    : ['tauri', 'bridge', 'fake', 'demo'].includes(platformMode);
}

export function selectedModel(state: AppState, conv: Conversation) {
  const models = state.modelsByAgent[conv.activeAgent];
  return models.find(model => model.id === conv.activeModel) ??
    models.find(model => Object.values(model.variants ?? {}).includes(conv.activeModel)) ??
    (conv.configuredModel && conv.activeModel
      ? { id: conv.activeModel, label: conv.activeModel, efforts: [conv.activeEffort] }
      : undefined);
}

export function canSendTurn(state: AppState, conv: Conversation) {
  const model = selectedModel(state, conv);
  return conv.loaded && !conv.archived && !conv.deleting && !state.restoringQueue && canSend(state) && !state.loadingModels[conv.activeAgent] && Boolean(model &&
    (!model.efforts.length || model.efforts.includes(conv.activeEffort)));
}
