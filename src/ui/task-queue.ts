// Background task queue: FIFO per chat, one active turn per chat and per working folder,
// persisted in SQLite so queued messages survive a reload and run exactly once.

import { movedContext } from './move-chat.js';
import type { AgentOptions } from '../core/agents/common.js';
import { appLog, errorFields } from '../core/log/logger.js';
import type { createConversationService } from '../core/conversations.js';
import { continuationNote, readContinuation, type Continuation } from '../core/continuation.js';
import { grantContinuation } from './grant-continuation.js';
import { AGENT_IDS } from '../core/limit-switch.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';
import type { QuestionRow } from '../core/store/questions.js';
import type { QueueInput, QueueItem, QueueStatus } from '../core/store/queue.js';
import type { openStore } from '../core/store/repo.js';
import { answerPrompt } from '../core/questions.js';
import { hasChatMcp } from './chat-mcp.js';
import { hasChatNetwork } from './chat-network.js';
import type { AgentId, AppState, ChatMessage, Conversation, Store } from './state.js';
import { nextId, selectedModel } from './state.js';
import type { MessageQuestion, RetryFields } from './turn-outcome.js';
import { retryFields } from './turn-outcome.js';
import type { createChatTurns } from './turns.js';
import { ensureStoredConversation, titleFromPrompt } from './turns.js';

type QueueRepo = NonNullable<Awaited<ReturnType<typeof openStore>>>;
type ChatService = ReturnType<typeof createConversationService>;
type ChatTurns = ReturnType<typeof createChatTurns>;

/** The turn methods the queue calls; the wiring layer forwards these to the live turn controller. */
export type TaskTurns = Pick<ChatTurns, 'send' | 'stop' | 'adopt' | 'input' | 'canInput' | 'folderOwner'>;

/** Permissions an agent accepts; the stored queue row is checked against this list. */
export type AgentPermission = NonNullable<AgentOptions['permission']>;
export type TaskKind = 'message' | 'answer' | 'retry' | 'background';
/** Queue statuses from SQLite, plus `added` for a message joined to the running turn. */
export type TaskStatus = QueueStatus | 'added';
export type HoldReason = 'paused' | 'question' | 'worktree' | 'quota' | 'folder' | 'slots' | 'running' | '';

/** Settings a queued turn runs with. Agent options from a retry context travel with it unchanged. */
export type TaskContext = Omit<AgentOptions, 'prompt' | 'files' | 'permission' | 'cwd'> & {
  agent: AgentId;
  permission: AgentPermission;
  cwd: string;
  networkAccess?: boolean;
  mcpAccess?: boolean;
  /** Set for a turn that only continues the session after a permission grant. */
  continuation?: Continuation;
};

export interface TaskItem {
  id: string;
  conversationId: string;
  kind: TaskKind;
  priority: number;
  prompt: string;
  titleText: string;
  files: string[];
  context: TaskContext;
  status: TaskStatus;
  assistantMessageId: string | null;
  createdAt: number;
  persisted: boolean;
  clientKey?: string | null;
}

/** A retry context with the permission and folder set, as `retryFields` always returns them. */
export type ResolvedRetry = RetryFields & { permission: AgentPermission; cwd: string };

export interface RetryOverride {
  permission?: AgentPermission;
  networkAccess?: boolean;
  mcpAccess?: boolean;
  background?: boolean;
  confirmContext?: boolean;
}

export interface RetryConfirmDetails {
  conv: Conversation;
  message: ChatMessage;
  context: ResolvedRetry;
  override: RetryOverride;
}

export interface TaskQueueDeps {
  store: Store;
  turns: TaskTurns;
  getRepo: () => QueueRepo | null;
  getChats: () => ChatService | null;
  quotaState?: (agent: AgentId, model?: string) => string;
  ensureLoaded?: (conv: Conversation) => Promise<void>;
  /** Called only for a settled result that the user did not skip, so the message is always present. */
  notifyDone?: (conv: Conversation, message: ChatMessage) => void;
  /** Continue a settled turn without a click. Null when it needs the normal notice; the promise must not reject. */
  autoRecover?: (conv: Conversation, message: ChatMessage) => Promise<void> | null;
  onRetryNeedsConfirmation?: (details: RetryConfirmDetails) => void;
  maxActive?: number;
  liveTurns?: () => Promise<string[]>;
  releaseTurn?: (id: string) => Promise<unknown>;
}

export interface SubmitInput {
  prompt: string;
  titleText?: string;
  files?: string[];
  clientKey?: string;
  networkAccess?: boolean;
  kind?: TaskKind;
  priority?: number;
  context?: TaskContext;
}

export const HOLD_LABELS: Record<Exclude<HoldReason, ''>, string> = {
  paused: 'Antrean dijeda setelah aplikasi dibuka ulang',
  question: 'Menunggu jawabanmu',
  worktree: 'Folder worktree hilang',
  quota: 'Menunggu kuota',
  folder: 'Menunggu chat lain di folder ini selesai.',
  slots: 'Menunggu slot agen',
  running: 'Menunggu giliran sebelumnya',
};

const MAX_ACTIVE = 8;
const PERMISSION_RETRY_KEY = 'permission-retry:';
const PERMISSION_RETRY_PRIORITY = 2;
const QUESTION_NOT_STORED = 'Jawaban belum tersimpan. Coba kirim lagi.';
const QUESTION_NOT_DISMISSED = 'Pertanyaan belum bisa dilewati. Coba lagi.';
const TASK_KINDS: readonly TaskKind[] = ['message', 'answer', 'retry', 'background'];
const AGENT_PERMISSIONS: readonly AgentPermission[] = ['read-only', 'workspace-write', 'ask', 'full', 'read', 'edit'];

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}

/** A missing or unknown permission falls back to `edit`, the same default `retryFields` uses. */
function rowPermission(value: string | null): AgentPermission {
  if (value && isOneOf(AGENT_PERMISSIONS, value)) return value;
  return 'edit';
}

/** Settings of the current composer, captured when the user sends. */
export function captureContext(state: AppState, conv: Conversation): TaskContext {
  const selected = selectedModel(state, conv);
  return {
    agent: conv.activeAgent,
    model: selected?.variants?.[conv.activeEffort] ?? selected?.id,
    ...(selected?.variants ? { modelVariants: selected.variants } : {}),
    ...(selected?.efforts.length ? { effort: conv.activeEffort } : {}),
    permission: conv.activePermission, cwd: conv.cwd || '~',
    ...(conv.additionalDirs?.length ? { additionalDirs: [...conv.additionalDirs] } : {}),
  };
}

/** Map one stored row to a queue item. Returns null when the row holds an agent or kind this app does not know. */
function parseRow(row: QueueItem): TaskItem | null {
  if (!isOneOf(AGENT_IDS, row.agent) || !isOneOf(TASK_KINDS, row.kind)) return null;
  const continuation = readContinuation(row.continuation);
  return {
    id: row.id, conversationId: row.conversationId, kind: row.kind, priority: row.priority, clientKey: row.clientKey,
    prompt: row.prompt, titleText: row.titleText ?? row.prompt, files: row.files,
    context: {
      agent: row.agent, ...(row.model ? { model: row.model } : {}), ...(row.effort ? { effort: row.effort } : {}),
      permission: rowPermission(row.permission), cwd: row.cwd, ...(row.networkAccess ? { networkAccess: true } : {}), ...(row.mcpAccess ? { mcpAccess: true } : {}), ...(continuation ? { continuation } : {}),
    },
    status: row.status, assistantMessageId: row.assistantMessageId, createdAt: row.createdAt, persisted: true,
  };
}

/** Listed rows with an unknown agent or kind are skipped, so one bad row cannot stop the whole queue from restoring. */
function itemsFrom(rows: readonly QueueItem[]): TaskItem[] {
  return rows.flatMap(row => {
    const item = parseRow(row);
    return item ? [item] : [];
  });
}

/** Fill the permission and folder the way `retryFields` does; the fields are already set, so this only types them. */
function withDefaults(retry: RetryFields): ResolvedRetry {
  return { ...retry, permission: retry.permission ?? 'edit', cwd: retry.cwd || '~' };
}

function resolveRetry(value: unknown): ResolvedRetry | null {
  const fields = retryFields(value);
  return fields ? withDefaults(fields) : null;
}

type StrippableRetry = RetryFields & { signal?: AbortSignal; planTasks?: unknown; networkAccess?: boolean; mcpAccess?: boolean; continuation?: Continuation };

/** The settings a queued turn keeps. The prompt, files, session, and live handles belong to the turn itself. */
function strip<T extends StrippableRetry>({
  prompt: _p, files: _f, sessionId: _s, signal: _sig, planTasks: _t, networkAccess: _network, mcpAccess: _mcp, continuation: _continuation, ...context
}: T) {
  return context;
}

export function createTaskQueue({
  store, turns, getRepo, getChats, quotaState = () => 'available', ensureLoaded = async () => {},
  notifyDone = () => {}, autoRecover = () => null, onRetryNeedsConfirmation = () => {}, maxActive = MAX_ACTIVE,
  liveTurns = async () => [], releaseTurn = async () => {},
}: TaskQueueDeps) {
  const { state } = store;
  let items: TaskItem[] = [];
  let interrupted: TaskItem[] = [];
  const paused = new Set<string>();
  const questionChats = new Set<string>();
  /** Question ids whose row is in SQLite, and the write still in flight for each pending question. */
  const storedQuestionIds = new Set<string>();
  const questionSaves = new Map<string, Promise<boolean>>();
  const pendingRetries = new Set<string>();
  /** Chats whose settled turn is being continued automatically right now. */
  const recovering = new Set<string>();
  /** Chats whose next turn may try despite quota data (event-based providers, user's "Coba lagi"). */
  const quotaOverride = new Set<string>();
  let adopting = false;
  let pumping = false;
  let again = false;

  const byConversation = (id: string) => state.conversations.find(conv => conv.id === id);
  const ordered = (list: TaskItem[]) => [...list].sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);

  /**
   * Another running chat whose turn works in any of `[cwd, ...additionalDirs]`. Uses the folders
   * the running turn actually started with, not the chat's current folder, which may have changed since.
   */
  function folderConflict(
    conv: Conversation,
    cwd = conv.cwd || '~',
    additionalDirs: readonly string[] | undefined = conv.additionalDirs,
  ): Conversation | null {
    return turns.folderOwner(conv, cwd, additionalDirs) ?? null;
  }

  function holdReason(conv: Conversation, head: TaskItem | undefined = ordered(items.filter(item => item.conversationId === conv.id && item.status === 'queued'))[0]): HoldReason {
    if (!head) return '';
    if (conv.running) return 'running';
    const permissionRetry = head.kind === 'retry' && head.clientKey?.startsWith(PERMISSION_RETRY_KEY);
    if (recovering.has(conv.id) && !permissionRetry) return 'running';
    if (questionChats.has(conv.id) && head.kind !== 'answer' && !permissionRetry) return 'question';
    if (paused.has(conv.id) && head.kind === 'message') return 'paused';
    if (conv.worktreeMissing) return 'worktree';
    if (!quotaOverride.has(conv.id)) {
      const qState = quotaState(head.context.agent, head.context.model);
      if (qState === 'blocked' || (qState === 'awaiting' && head.kind === 'message')) return 'quota';
    }
    if (folderConflict(conv, head.context.cwd, head.context.additionalDirs ?? conv.additionalDirs)) return 'folder';
    if (state.conversations.filter(other => other.running).length >= maxActive) return 'slots';
    return '';
  }

  /** Start every queue head that may run now. Re-entrant calls collapse into one more pass. */
  async function pump(): Promise<void> {
    if (adopting) return;
    if (pumping) { again = true; return; }
    pumping = true;
    try {
      do {
        again = false;
        const heads = new Map<string, TaskItem>();
        for (const item of ordered(items)) {
          if (item.status === 'queued' && !heads.has(item.conversationId)) heads.set(item.conversationId, item);
        }
        for (const head of [...heads.values()].sort((a, b) => a.createdAt - b.createdAt)) {
          const conv = byConversation(head.conversationId);
          if (!conv || conv.archived || conv.deleting || holdReason(conv, head)) continue;
          if (!conv.loaded) await ensureLoaded(conv);
          // Restored queue rows from SQLite carry primary cwd; hydrate additionalDirs from loaded chat_folders.
          if (!head.context.additionalDirs?.length && conv.additionalDirs?.length) {
            const project = store.state.projects.find(entry => entry.id === conv.projectId);
            const legacy = !conv.worktree && project?.internalPath && conv.cwd === `${project.internalPath}/workspace`
              && head.context.cwd === conv.additionalDirs[0];
            head.context = { ...head.context, cwd: legacy ? conv.cwd : head.context.cwd, additionalDirs: [...conv.additionalDirs] };
          }
          // Loading history is an await: the chat, its folders, and any folder owner are checked again.
          // A head cancelled while the history loaded is no longer in the queue and must not start.
          if (!conv.loaded || conv.running || head.status !== 'queued' || !items.includes(head) || holdReason(conv, head)) continue;
          head.status = 'running';
          const started = turns.send(head.prompt, head.titleText, head.files, conv, {
            queueId: head.persisted ? head.id : null, context: head.context,
          });
          if (!started) head.status = 'queued';
          else quotaOverride.delete(conv.id);
        }
      } while (again);
    } finally {
      pumping = false;
      store.notify();
    }
  }

  /**
   * Queue a message from the composer. Returns false only when nothing was recorded.
   */
  async function submit(conv: Conversation, { prompt, titleText = prompt, files = [], clientKey, kind = 'message', priority = 0, context, networkAccess = false }: SubmitInput): Promise<boolean> {
    if (state.restoringQueue || !prompt.trim() || !conv.loaded || conv.archived || conv.deleting) return false;
    const captured: TaskContext = context ?? { ...captureContext(state, conv), ...(networkAccess ? { networkAccess: true } : {}) };
    const repo = getRepo();
    const chats = getChats();
    let item: TaskItem = {
      id: nextId('task'), conversationId: conv.id, kind, priority, prompt, titleText, files, context: captured,
      status: 'queued', createdAt: Date.now(), persisted: false, clientKey, assistantMessageId: null,
    };
    if (repo?.enqueueTurn && chats) {
      if (!conv.persisted && !conv.messages.length && !conv.customTitle) conv.title = titleFromPrompt(titleText);
      await ensureStoredConversation(store, chats, conv);
      const { item: row, created } = await repo.enqueueTurn({
        conversationId: conv.id, prompt, titleText, files,
        // The store keeps the kind as text; `background` is not in its input type yet, so it is narrowed here.
        kind: kind as QueueInput['kind'], priority, clientKey: clientKey ?? null,
        agent: captured.agent, model: captured.model ?? null, effort: captured.effort ?? null,
        permission: captured.permission, cwd: captured.cwd, networkAccess: captured.networkAccess === true, mcpAccess: captured.mcpAccess === true,
        continuation: captured.continuation ? JSON.stringify(captured.continuation) : null,
      });
      if (!created) return true;
      const parsed = parseRow(row);
      if (!parsed) throw new Error(`Jenis agen tidak dikenal pada antrean: ${row.agent}`);
      item = { ...parsed, context: { ...captured, cwd: row.cwd } };
    }
    items.push(item);
    appLog.info('queue', 'queued', { chatId: conv.id, agent: captured.agent, count: items.length });
    // A new prompt means the user has moved on from an interrupted turn, so its alert must clear.
    if (kind === 'message') clearInterrupted(conv.id);
    if (kind !== 'message') paused.delete(conv.id);
    // While Claude works, a new message joins the running turn instead of waiting for it to end.
    // Background tasks never join the running turn; they run independently.
    if (kind === 'message' && conv.running && !holdsBehind(item) && addToRunningTurn(conv, item)) return true;
    void pump();
    return true;
  }

  /** Drop the interrupted alert of a chat: memory first, then the stored rows so a reload stays clear. */
  function clearInterrupted(conversationId: string) {
    const stale = interrupted.filter(entry => entry.conversationId === conversationId);
    if (!stale.length) return;
    interrupted = interrupted.filter(entry => entry.conversationId !== conversationId);
    for (const entry of stale) void getRepo()?.dismissInterrupted?.(entry.id)?.catch?.(() => {});
    store.notify();
  }

  /** Earlier queued messages of the chat keep their order: a later one does not jump ahead. */
  function holdsBehind(item: TaskItem): boolean {
    return items.some(entry => entry !== item && entry.conversationId === item.conversationId
      && entry.status === 'queued' && entry.createdAt <= item.createdAt);
  }

  function addToRunningTurn(conv: Conversation, item: TaskItem): boolean {
    if (item.context.networkAccess || item.context.mcpAccess || hasChatNetwork(conv, item.context) || hasChatMcp(conv, item.context) || item.files.length || !turns.input?.(conv, item.prompt, item.id, item.context.agent, item.context.permission)) return false;
    item.status = 'added';
    paused.delete(conv.id);
    store.notify();
    return true;
  }

  /** Whether a queued message of this chat can join the running turn now. */
  function canAdd(conv: Conversation, item: TaskItem): boolean {
    return Boolean(conv.running && !item.context.networkAccess && !item.context.mcpAccess && !hasChatNetwork(conv, item.context) && !hasChatMcp(conv, item.context) && !item.files.length && turns.canInput?.(conv, item.context.agent, item.context.permission));
  }

  /** The agent has read an added message: it is part of the running turn now. */
  function onInputRead(conv: Conversation, id: string | null): void {
    const item = items.find(entry => entry.status === 'added' && entry.conversationId === conv.id && (!id || entry.id === id));
    if (!item) return;
    items = items.filter(entry => entry !== item);
    if (item.persisted) void getRepo()?.completeQueued?.(item.id).catch(() => {});
    store.notify();
  }

  /** Queued items of one chat still bound to a specific folder. */
  function queuedAt(conversationId: string, cwd: string): TaskItem[] {
    return ordered(items.filter(item => item.conversationId === conversationId
      && item.status === 'queued' && item.context.cwd === cwd));
  }

  /**
   * Explicit worktree recovery: move queued items bound to the old folder into the origin.
   * SQLite is written first and in-memory contexts follow the rows the write returned.
   */
  async function moveQueued(conversationId: string, fromCwd: string, toCwd: string): Promise<number> {
    const matching = queuedAt(conversationId, fromCwd);
    if (!matching.length) return 0;
    const repo = getRepo();
    if (repo?.retargetQueued) {
      const rows = await repo.retargetQueued({ conversationId, fromCwd, toCwd });
      if (!Array.isArray(rows)) throw new Error('Gagal memindahkan antrean ke folder asal.');
      // The repo returns untyped SQL rows, so each field is checked before it is used.
      const written = new Map<string, string>();
      for (const row of rows) {
        if (typeof row.id === 'string') written.set(row.id, typeof row.cwd === 'string' ? row.cwd : toCwd);
      }
      for (const item of matching) {
        const cwd = written.get(item.id);
        if (item.persisted && cwd !== undefined) item.context = { ...item.context, cwd, additionalDirs: undefined };
        else if (!item.persisted) item.context = { ...item.context, cwd: toCwd, additionalDirs: undefined };
      }
      if (queuedAt(conversationId, fromCwd).length) throw new Error('Sebagian tugas masih memakai folder worktree lama.');
      store.notify();
      return rows.length;
    }
    for (const item of matching) item.context = { ...item.context, cwd: toCwd, additionalDirs: undefined };
    store.notify();
    return matching.length;
  }

  /** Explicit worktree recovery: cancel queued items bound to the old folder. */
  async function cancelQueuedAt(conversationId: string, cwd: string): Promise<number> {
    const matching = queuedAt(conversationId, cwd);
    if (!matching.length) return 0;
    const repo = getRepo();
    if (repo?.cancelQueuedAt) {
      const rows = await repo.cancelQueuedAt({ conversationId, cwd });
      if (!Array.isArray(rows)) throw new Error('Gagal membatalkan antrean di folder worktree.');
      const cancelled = new Set(rows.map(row => row.id));
      items = items.filter(item => !(item.persisted ? cancelled.has(item.id) : matching.includes(item)));
      if (queuedAt(conversationId, cwd).length) throw new Error('Sebagian tugas masih memakai folder worktree lama.');
      store.notify();
      return cancelled.size;
    }
    items = items.filter(item => !matching.includes(item));
    store.notify();
    return matching.length;
  }

  async function cancel(id: string): Promise<boolean> {
    const item = items.find(entry => entry.id === id && entry.status === 'queued');
    if (!item) return false;
    if (item.persisted && !await getRepo()?.cancelQueued(id)) return false;
    items = items.filter(entry => entry !== item);
    store.notify();
    // The cancelled head may have been the only thing holding the next message of another agent back.
    void pump();
    return true;
  }

  /**
   * "Kirim sekarang": Claude reads the message in its running turn without stopping. For agents that
   * cannot take input mid-turn, the message moves first and the running turn stops, so it starts next
   * in the same session.
   */
  async function sendNow(id: string): Promise<boolean> {
    const item = items.find(entry => entry.id === id && entry.status === 'queued');
    if (!item) return false;
    const conv = byConversation(item.conversationId);
    if (conv && addToRunningTurn(conv, item)) return true;
    const others = items.filter(entry => entry !== item && entry.conversationId === item.conversationId && entry.status === 'queued');
    const priority = Math.max(item.priority, ...others.map(entry => entry.priority + 1));
    if (item.persisted && priority !== item.priority && !await getRepo()?.promoteQueued?.(id, priority)) return false;
    item.priority = priority;
    paused.delete(item.conversationId);
    store.notify();
    if (conv?.running) turns.stop?.(conv);
    else void pump();
    return true;
  }

  function resume(conversationId: string): void {
    paused.delete(conversationId);
    void pump();
  }

  /** Try the next turn once even though quota data says the model is blocked or unconfirmed. */
  function retryQuota(conversationId: string): void {
    quotaOverride.add(conversationId);
    void pump();
  }

  /**
   * Called by turns when a turn ends (or was already started elsewhere).
   */
  function onSettled(conv: Conversation, message: ChatMessage | null, { queueId = null, skipped = false }: { queueId?: string | null, skipped?: boolean } = {}): void {
    const item = items.find(entry => entry.status === 'running' && entry.conversationId === conv.id
      && (!queueId || entry.id === queueId));
    if (item) items = items.filter(entry => entry !== item);
    // Added messages the agent never read (stop, error) go back to the front of the queue.
    for (const entry of items) {
      if (entry.conversationId === conv.id && entry.status === 'added') entry.status = 'queued';
    }
    if (item?.persisted && !skipped) {
      const status = message?.status === 'done' ? 'done' : message?.status === 'stopped' ? 'stopped' : 'error';
      void getRepo()?.finishQueued(item.id, status).catch(error => {
        appLog.warn('queue', 'queue-finish-failed', { chatId: conv.id, ...errorFields(error) });
      });
    }
    if (message?.question?.status === 'pending') {
      questionChats.add(conv.id);
      void persistQuestion(conv, message);
    }
    const recovery = message && !skipped ? autoRecover(conv, message) : null;
    if (recovery) {
      // Queued messages wait, so the recovered turn really runs next.
      recovering.add(conv.id);
      void recovery.finally(() => {
        recovering.delete(conv.id);
        void pump();
      });
    } else if (message && !skipped) notifyDone(conv, message);
    void pump();
  }

  /**
   * The SQLite row of a pending question. Every attempt uses the same id, so a retry cannot store a second row.
   */
  function questionRecord(conv: Conversation, question: MessageQuestion, id: string, retryContext: ChatMessage['retryContext']) {
    return {
      id, conversationId: conv.id, prompt: question.prompt,
      options: question.options, context: retryContext ? strip(retryContext) : {},
    };
  }

  /**
   * Store the question row. Resolves true only when SQLite holds the row. A failed write is not
   * remembered as saved, so the next attempt tries again with the same id.
   */
  function persistQuestion(conv: Conversation, message: ChatMessage): Promise<boolean> {
    const question = message.question;
    const qid = question?.id;
    const repo = getRepo();
    if (!question || !qid || !repo?.saveQuestion || storedQuestionIds.has(qid)) return Promise.resolve(true);
    const inFlight = questionSaves.get(qid);
    if (inFlight) return inFlight;
    const attempt = (async () => {
      try {
        await repo.saveQuestion(questionRecord(conv, question, qid, message.retryContext));
        return true;
      } catch {
        // The write may have committed before its error surfaced. Only a row that is actually there counts.
        const rows = await repo.listQuestions?.(conv.id).catch(() => null);
        return Array.isArray(rows) && rows.some(row => row.id === qid);
      }
    })().then(saved => {
      if (saved) storedQuestionIds.add(qid);
      return saved;
    }).finally(() => questionSaves.delete(qid));
    questionSaves.set(qid, attempt);
    return attempt;
  }

  /** The question row SQLite holds for this message, or null when none exists or the read fails. */
  async function storedQuestion(conv: Conversation, message: ChatMessage): Promise<QuestionRow | null> {
    const rows = await getRepo()?.listQuestions?.(conv.id).catch(() => null);
    return Array.isArray(rows) ? rows.find(row => row.id === message.question?.id) ?? null : null;
  }

  /** Take over the state SQLite already recorded for a question that another answer or dismissal settled. */
  function adoptStoredQuestion(conv: Conversation, question: MessageQuestion, row: Pick<QuestionRow, 'status' | 'answer'>): void {
    question.status = row.status;
    question.answer = row.answer ?? null;
    questionChats.delete(conv.id);
    store.notify();
    void pump();
  }

  function modelVariantsFor(agent: AgentId, model: string | undefined): TaskContext['modelVariants'] {
    if (!model) return undefined;
    const models = state.modelsByAgent?.[agent] ?? [];
    const entry = models.find(item => item.id === model || Object.values(item.variants ?? {}).includes(model));
    return entry?.variants;
  }

  /** Attachment copies referenced by an older stored user prompt. */
  function attachmentPaths(text: string): string[] {
    const paths: string[] = [];
    for (const match of String(text ?? '').matchAll(/^Lampiran:[ \t]+(\/[^\n\r\0]+)[ \t]*$/gim)) {
      const path = match[1].trim();
      if (path && !paths.includes(path)) paths.push(path);
    }
    return paths;
  }

  /** Context of a failed turn reconstructed from the queue row linked to its assistant message. */
  async function linkedQueueRetryContext(conv: Conversation, message: ChatMessage): Promise<ResolvedRetry | null> {
    const repo = getRepo();
    if (!repo || !message?.id) return null;
    try {
      let row: QueueItem | null | undefined = await repo.getQueueForMessage?.(message.storedId ?? message.id);
      if (!row && repo.listQueue) {
        const rows = await repo.listQueue({
          conversationId: conv.id, statuses: ['done', 'error', 'stopped', 'interrupted'],
        });
        row = rows?.find(entry => entry.assistantMessageId === (message.storedId ?? message.id));
      }
      if (!row || row.conversationId !== conv.id || typeof row.prompt !== 'string') return null;
      const item = parseRow(row);
      if (!item) return null;
      const variants = modelVariantsFor(item.context.agent, item.context.model);
      return resolveRetry({
        ...item.context, ...(variants ? { modelVariants: variants } : {}), prompt: row.prompt, files: item.files,
      });
    } catch {
      return null;
    }
  }

  /** Best-effort context for a legacy failure saved without metadata or a queue row. */
  function legacyRetryContext(conv: Conversation, message: ChatMessage): ResolvedRetry | null {
    const idx = conv.messages.indexOf(message);
    const prevUser = (idx > 0 ? conv.messages.slice(0, idx) : conv.messages)
      .findLast(item => item.role === 'user' && item.text?.trim());
    if (!prevUser?.text?.trim()) return null;
    const agent = message.agent || conv.activeAgent;
    return resolveRetry({
      prompt: prevUser.text, files: attachmentPaths(prevUser.text), agent,
      ...(message.model ? { model: message.model } : {}),
      ...(message.effort ? { effort: message.effort } : {}),
      permission: conv.activePermission || 'edit', cwd: conv.cwd || '~',
    });
  }

  /**
   * Continue a chat whose CLI session no longer exists. The local history stays. The stale session
   * is ended in the store and forgotten here, so the retry starts a session from the summary that a
   * manual agent switch would build, and later resumes cannot reuse the stale id.
   */
  async function recoverSession(conv: Conversation, message: ChatMessage): Promise<boolean> {
    const agent = message.agent;
    if (!agent || message.error?.code !== MISSING_SESSION_CODE || conv.running || conv.deleting) return false;
    // A later reply from this agent means the chat already moved on to a fresh session.
    const continued = conv.messages.some(item => item !== message && item.role === 'assistant' && item.agent === agent
      && item.createdAt >= message.createdAt && (item.status === 'done' || item.status === 'streaming'));
    if (continued) return false;
    const repo = getRepo();
    if (conv.persisted) {
      if (!repo?.endAgentSessions) return false;
      await repo.endAgentSessions(conv.id, [agent]);
    }
    if (conv.sessions) delete conv.sessions[agent];
    return retry(conv, message, { permission: conv.activePermission });
  }

  /** Run a turn again on explicit user action (error, interrupted, or blocked with new permission). */
  async function retry(
    conv: Conversation, message: ChatMessage, override: RetryOverride = {}, onNeedsConfirmation?: () => void,
  ): Promise<boolean> {
    const pendingKey = `${conv.id}:${message.id}`;
    if (pendingRetries.has(pendingKey)) return false;
    if (override?.networkAccess && !message.networkIssue?.canRetry) return false;
    if (override?.mcpAccess && !message.mcpIssue?.canRetry) return false;
    pendingRetries.add(pendingKey);
    try {
      const { confirmContext = false, background = false, ...overrides } = override;
      let retryContext = resolveRetry(message.retryContext);
      if (!retryContext) retryContext = await linkedQueueRetryContext(conv, message);
      if (!retryContext && message.retryNeedsConfirmation) retryContext = legacyRetryContext(conv, message);
      if (retryContext && message.retryNeedsConfirmation && !confirmContext) {
        onRetryNeedsConfirmation({ conv, message, context: retryContext, override: overrides });
        onNeedsConfirmation?.();
        return false;
      }
      if (!retryContext) {
        const legacy = legacyRetryContext(conv, message);
        if (!legacy) return false;
        if (!confirmContext) {
          onRetryNeedsConfirmation({ conv, message, context: legacy, override: overrides });
          onNeedsConfirmation?.();
          return false;
        }
        retryContext = legacy;
      }
      const context = { ...strip(retryContext), ...overrides };
      const permissionRetry = (overrides.permission === 'edit' || overrides.permission === 'ask') && ['read-only', 'read'].includes(retryContext.permission)
        && message.blocked?.actions?.includes('change-permission');
      const approvedRetry = permissionRetry || overrides.networkAccess === true || overrides.mcpAccess === true;
      const keyPrefix = approvedRetry ? PERMISSION_RETRY_KEY : 'retry:';
      // A turn that failed before any output may never have reached the session, so it gets the original request.
      const started = message.status === 'done' || Boolean(message.text || message.steps?.length || message.blocked);
      // Read before the grant clears the fields that name the blocked step.
      const continuation = approvedRetry && started
        ? grantContinuation(conv, message, overrides, retryContext.prompt) : undefined;
      const accepted = await submit(conv, {
        prompt: retryContext.prompt, files: retryContext.files ?? [], kind: background ? 'background' : 'retry',
        context: { ...context, ...(continuation ? { continuation } : {}) },
        ...(continuation ? { titleText: continuationNote(continuation) } : {}),
        priority: approvedRetry ? PERMISSION_RETRY_PRIORITY : 1,
        // Unique per attempt: a finished or lost earlier retry must not silently block a new one.
        clientKey: `${keyPrefix}${message.id}:${crypto.randomUUID()}`,
      });
      if (accepted) {
        message.retryNeedsConfirmation = false;
        // The failed attempt is superseded by this retry, so its error must not come back after a reload.
        message.error = null;
        message.status = 'superseded';
        delete message.networkIssue;
        delete message.mcpIssue;
        if (message.blocked?.state === 'blocked') message.blocked = { ...message.blocked, state: 'resolved' };
        await getRepo()?.updateMessage(message.storedId ?? message.id, { status: 'superseded' }).catch(() => {});
        // Clear every interrupted entry of this turn, matched by task id or assistant message id, so the
        // "Terputus" alert goes away even when the entry was found without a message link.
        const settled = interrupted.filter(entry => entry.conversationId === conv.id
          && (entry.id === message.interruptedTaskId || entry.assistantMessageId === (message.storedId ?? message.id)));
        if (settled.length) {
          const ids = new Set(settled.map(entry => entry.id));
          interrupted = interrupted.filter(entry => !ids.has(entry.id));
          for (const id of ids) void getRepo()?.dismissInterrupted(id).catch(() => {});
          store.notify();
        }
        message.interruptedTaskId = undefined;
      }
      return accepted;
    } finally {
      pendingRetries.delete(pendingKey);
    }
  }

  /** Answer a pending question once and continue the same session before ordinary messages. */
  async function answer(conv: Conversation, message: ChatMessage, answer: string): Promise<boolean> {
    const question = message.question;
    const text = answer.trim();
    if (!question || question.status !== 'pending' || !text) return false;
    question.status = 'answering';
    const context: TaskContext = message.retryContext ? strip(withDefaults(message.retryContext))
      : { agent: message.agent ?? conv.activeAgent, model: message.model, effort: message.effort, permission: conv.activePermission, cwd: conv.cwd };
    const prompt = answerPrompt(question.prompt, text);
    const repo = getRepo();
    try {
      if (repo?.answerQuestion && question.id) {
        // Without a stored row no follow-up may be queued: the answer is retried by the user instead.
        if (!await persistQuestion(conv, message)) throw new Error(QUESTION_NOT_STORED);
        const row = await repo.answerQuestion(question.id, text, {
          conversationId: conv.id, prompt, titleText: text, agent: context.agent, model: context.model ?? null,
          effort: context.effort ?? null, permission: context.permission, cwd: context.cwd || '~',
        });
        if (!row) {
          // Either another answer or a dismissal settled the question first, or the row is not there.
          const stored = await storedQuestion(conv, message);
          if (stored?.status === 'answered' || stored?.status === 'dismissed') {
            adoptStoredQuestion(conv, question, stored);
            return false;
          }
          throw new Error(QUESTION_NOT_STORED);
        }
        const item = parseRow(row);
        if (!item) throw new Error(`Jenis agen tidak dikenal pada antrean: ${row.agent}`);
        items.push({ ...item, titleText: text, context: { ...context, cwd: row.cwd } });
      } else {
        items.push({ id: nextId('task'), conversationId: conv.id, kind: 'answer', priority: 1, prompt, titleText: text,
          files: [], context, status: 'queued', createdAt: Date.now(), persisted: false, assistantMessageId: null });
      }
      question.status = 'answered';
      question.answer = text;
      questionChats.delete(conv.id);
      void pump();
      return true;
    } catch (error) {
      question.status = 'pending';
      store.notify();
      throw error;
    }
  }

  /**
   * Skip a pending question. Returns false when the question was already settled elsewhere. Throws when
   * SQLite refused the change; the question then stays pending so the user can try again.
   */
  async function dismissQuestion(conv: Conversation, message: ChatMessage): Promise<boolean> {
    const question = message.question;
    if (question?.status !== 'pending') return false;
    const repo = getRepo();
    if (question.id && repo?.dismissQuestion) {
      if (!await persistQuestion(conv, message)) throw new Error(QUESTION_NOT_STORED);
      // A failed write is treated like "not changed"; the stored row decides whether it actually landed.
      const dismissed = await repo.dismissQuestion(question.id).catch(() => null);
      if (!dismissed) {
        const stored = await storedQuestion(conv, message);
        if (!stored || stored.status === 'pending') throw new Error(QUESTION_NOT_DISMISSED);
        adoptStoredQuestion(conv, question, stored);
        return false;
      }
    }
    question.status = 'dismissed';
    questionChats.delete(conv.id);
    void pump();
    return true;
  }

  /**
   * After a restart: rows whose process the host still owns keep running and are adopted again; other
   * running rows become interrupted. Queued rows wait for "Lanjutkan antrean".
   */
  async function restore(): Promise<void> {
    const repo = getRepo();
    if (!repo?.recoverQueue) return;
    const live = new Set((await liveTurns().catch(() => [])).map(String));
    await repo.recoverQueue({ keep: [...live] });
    const rows = await repo.listQueue({ statuses: ['queued', 'interrupted', 'running'] });
    const running = itemsFrom(rows.filter(row => row.status === 'running' && live.has(row.id)));
    const pendingQuestions = await repo.listPendingQuestionChats();
    items = [...itemsFrom(rows.filter(row => row.status === 'queued')), ...running];
    interrupted = itemsFrom(rows.filter(row => row.status === 'interrupted'));
    for (const item of items) if (item.kind === 'message' && item.status === 'queued') paused.add(item.conversationId);
    for (const id of pendingQuestions) questionChats.add(id);
    // Reserve active chats and folders before any follow-up can start.
    adopting = true;
    try {
      store.notify();
      await Promise.all(running.map(adopt));
    } finally { adopting = false; }
    void pump();
  }

  /**
   * Follow a running turn again. When the chat or its stored message is unavailable, the row is
   * marked interrupted like before, so the user can retry; nothing is ever spawned again.
   */
  async function adopt(item: TaskItem): Promise<void> {
    const conv = byConversation(item.conversationId);
    let started = false;
    try {
      if (conv && !conv.archived && !conv.deleting) {
        if (!conv.loaded) await ensureLoaded(conv);
        started = Boolean(turns.adopt?.(conv, item));
      }
    } catch (error) {
      started = false;
      appLog.warn('queue', 'queue-adopt-failed', { chatId: item.conversationId, ...errorFields(error, [item.prompt]) });
    }
    if (started) return;
    items = items.filter(entry => entry !== item);
    const repo = getRepo();
    // The host can no longer be followed here, so stop its process instead of leaving it unowned.
    await Promise.resolve(releaseTurn(item.id)).catch(() => {});
    if (!repo) throw new Error('Penyimpanan antrean belum siap.');
    await repo.recoverQueue({ keep: items.filter(entry => entry.status === 'running' && entry.persisted).map(entry => entry.id) });
    const rows = await repo.listQueue({ statuses: ['interrupted'] });
    interrupted = itemsFrom(rows);
    store.notify();
  }

  /** Retries of a moved chat run with its new folder and permission, never the old ones. */
  function retargetInterrupted(conv: Conversation): void {
    const target = {
      cwd: conv.cwd, additionalDirs: conv.additionalDirs, permission: conv.activePermission,
    };
    for (const item of interrupted) {
      if (item.conversationId === conv.id) item.context = movedContext(item.context, target);
    }
  }

  /**
   * Attach queue state to messages loaded from history: retry context for interrupted turns
   * and the answer state of questions.
   */
  async function decorate(conv: Conversation): Promise<void> {
    for (const item of interrupted.filter(entry => entry.conversationId === conv.id)) {
      const message = conv.messages.find(entry => entry.id === item.assistantMessageId);
      if (!message) continue;
      const variants = modelVariantsFor(item.context.agent, item.context.model);
      const retry = resolveRetry({
        ...item.context, ...(variants ? { modelVariants: variants } : {}), prompt: item.prompt, files: item.files,
      });
      message.retryContext = retry ?? undefined;
      message.interruptedTaskId = item.id;
    }
    const failed = conv.messages.filter(message => message.role === 'assistant' && !message.retryContext
      && ['error', 'interrupted', 'stopped'].includes(message.status ?? ''));
    if (failed.length) {
      const rows = await getRepo()?.listQueue?.({
        conversationId: conv.id, statuses: ['done', 'error', 'stopped', 'interrupted'],
      }).catch(() => []) ?? [];
      for (const message of failed) {
        const row = rows.find(entry => entry.assistantMessageId === (message.storedId ?? message.id));
        const item = row ? parseRow(row) : null;
        if (row && item) {
          const variants = modelVariantsFor(item.context.agent, item.context.model);
          const retry = resolveRetry({
            ...item.context, ...(variants ? { modelVariants: variants } : {}), prompt: row.prompt, files: item.files,
          });
          message.retryContext = retry ?? undefined;
          // Link the interrupted row here too, so a later retry can clear its alert.
          if (row.status === 'interrupted') message.interruptedTaskId = row.id;
          continue;
        }
        const legacy = legacyRetryContext(conv, message);
        if (legacy) {
          message.retryContext = legacy;
          message.retryNeedsConfirmation = true;
        }
      }
    }
    const asked = conv.messages.filter(message => message.question?.id);
    if (!asked.length) return;
    const rows = await getRepo()?.listQuestions?.(conv.id).catch(() => []) ?? [];
    for (const message of asked) {
      const question = message.question;
      if (!question) continue;
      const row = rows.find(entry => entry.id === question.id);
      if (row) {
        question.status = row.status;
        question.answer = row.answer;
        if (row.status === 'pending') questionChats.add(conv.id);
        continue;
      }
      // The question text survived but its row did not: store it again so the chat stays on hold.
      if (question.status === 'pending') {
        await persistQuestion(conv, message);
        questionChats.add(conv.id);
      }
    }
  }

  return {
    submit, cancel, sendNow, onInputRead, canAdd, resume, retryQuota, retry, recoverSession, answer, dismissQuestion, restore, decorate, onSettled, pump,
    queuedAt, moveQueued, cancelQueuedAt, retargetInterrupted,
    hasConversation: (id: string): boolean => items.some(item => item.conversationId === id),
    /** Queued items of one chat, in the order they run. */
    queued: (conversationId: string): TaskItem[] => ordered(items.filter(item => item.conversationId === conversationId && item.status === 'queued')),
    /** Messages added to the running turn that the agent has not read yet. */
    added: (conversationId: string): TaskItem[] => items.filter(item => item.conversationId === conversationId && item.status === 'added'),
    all: (): TaskItem[] => ordered(items),
    interruptedFor: (conversationId: string): TaskItem[] => interrupted.filter(item => item.conversationId === conversationId),
    isPaused: (conversationId: string): boolean => paused.has(conversationId) && items.some(item => item.conversationId === conversationId && item.status === 'queued'),
    isRecovering: (conversationId: string): boolean => recovering.has(conversationId),
    hasQuestion: (conversationId: string): boolean => questionChats.has(conversationId),
    holdReason, folderConflict,
  };
}
