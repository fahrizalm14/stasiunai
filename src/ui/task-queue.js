import { hasChatNetwork } from './chat-network.js';
import { hasChatMcp } from './chat-mcp.js';
// Background task queue: FIFO per chat, one active turn per chat and per working folder,
// persisted in SQLite so queued messages survive a reload and run exactly once.

import { answerPrompt } from '../core/questions.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';
import { nextId, selectedModel } from './state.js';
import { retryFields } from './turn-outcome.js';
import { ensureStoredConversation, titleFromPrompt } from './turns.js';

/** @typedef {import('./state.js').Conversation} Conversation */
/** @typedef {import('./state.js').ChatMessage} ChatMessage */
/**
 * @typedef {{agent: import('./state.js').AgentId, model?: string, modelVariants?: object, effort?: string,
 *   permission: string, cwd: string, remote?: boolean, networkAccess?: boolean, mcpAccess?: boolean}} TaskContext
 * @typedef {{id: string, conversationId: string, kind: 'message'|'answer'|'retry'|'background', priority: number,
 *   prompt: string, titleText: string, files: string[], context: TaskContext,
 *   status: 'queued'|'running'|'interrupted'|'added', assistantMessageId?: string | null, createdAt: number,
 *   persisted: boolean, clientKey?: string | null}} TaskItem
 * @typedef {'paused'|'question'|'worktree'|'quota'|'folder'|'slots'|'running'|''} HoldReason
 */

export const HOLD_LABELS = {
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

/**
 * Settings of the current composer, captured when the user sends.
 * @param {ReturnType<typeof import('./state.js').createStore>['state']} state @param {Conversation} conv
 * @returns {TaskContext}
 */
export function captureContext(state, conv) {
  const selected = selectedModel(state, conv);
  return {
    agent: conv.activeAgent,
    model: selected?.variants?.[conv.activeEffort] ?? selected?.id,
    ...(selected?.variants ? { modelVariants: selected.variants } : {}),
    ...(selected?.efforts.length ? { effort: conv.activeEffort } : {}),
    permission: conv.activePermission, cwd: conv.cwd || '~',
    ...(conv.activeAgent === 'agy' && conv.remote ? { remote: true } : {}),
  };
}

/** @param {any} row @returns {TaskItem} */
function fromRow(row) {
  return {
    id: row.id, conversationId: row.conversationId, kind: row.kind, priority: row.priority, clientKey: row.clientKey,
    prompt: row.prompt, titleText: row.titleText ?? row.prompt, files: row.files,
    context: {
      agent: row.agent, ...(row.model ? { model: row.model } : {}), ...(row.effort ? { effort: row.effort } : {}),
      permission: row.permission ?? 'edit', cwd: row.cwd, ...(row.networkAccess ? { networkAccess: true } : {}), ...(row.mcpAccess ? { mcpAccess: true } : {}), ...(row.remote ? { remote: true } : {}),
    },
    status: row.status, assistantMessageId: row.assistantMessageId, createdAt: row.createdAt, persisted: true,
  };
}

/**
 * @param {{
 *   store: ReturnType<typeof import('./state.js').createStore>,
 *   turns: ReturnType<typeof import('./turns.js').createChatTurns>,
 *   getRepo: () => any, getChats: () => any,
 *   quotaState?: (agent: string, model?: string) => string,
 *   ensureLoaded?: (conv: Conversation) => Promise<void>,
 *   notifyDone?: (conv: Conversation, message: ChatMessage | null) => void,
 *   onRetryNeedsConfirmation?: (details: {conv: Conversation, message: ChatMessage,
 *     context: any, override: Record<string, any>}) => void,
 *   maxActive?: number,
 *   liveTurns?: () => Promise<string[]>,
 *   releaseTurn?: (id: string) => Promise<unknown>,
 * }} deps
 */
export function createTaskQueue({
  store, turns, getRepo, getChats, quotaState = () => 'available', ensureLoaded = async () => {},
  notifyDone = () => {}, onRetryNeedsConfirmation = () => {}, maxActive = MAX_ACTIVE,
  liveTurns = async () => [], releaseTurn = async () => {},
}) {
  const { state } = store;
  /** @type {TaskItem[]} */
  let items = [];
  /** @type {TaskItem[]} */
  let interrupted = [];
  const paused = new Set();
  const questionChats = new Set();
  /** Question ids whose row is in SQLite, and the write still in flight for each pending question. */
  const storedQuestionIds = new Set();
  /** @type {Map<string, Promise<boolean>>} */
  const questionSaves = new Map();
  const pendingRetries = new Set();
  /** Chats whose next turn may try despite quota data (event-based providers, user's "Coba lagi"). */
  const quotaOverride = new Set();
  let adopting = false;
  let pumping = false;
  let again = false;

  const byConversation = id => state.conversations.find(conv => conv.id === id);
  const ordered = list => [...list].sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);

  /**
   * Another running chat whose turn works in the same folder as `cwd`. Uses the folder the running
   * turn started with, not the chat's current folder, which may have changed since.
   * @param {Conversation} conv @param {string} [cwd]
   * @returns {Conversation | null}
   */
  function folderConflict(conv, cwd = conv.cwd || '~') {
    return turns.folderOwner(conv, cwd) ?? null;
  }

  /** @param {Conversation} conv @param {TaskItem} [head] @returns {HoldReason} */
  function holdReason(conv, head = ordered(items.filter(item => item.conversationId === conv.id && item.status === 'queued'))[0]) {
    if (!head) return '';
    if (conv.running) return 'running';
    const permissionRetry = head.kind === 'retry' && head.clientKey?.startsWith(PERMISSION_RETRY_KEY);
    if (questionChats.has(conv.id) && head.kind !== 'answer' && !permissionRetry) return 'question';
    if (paused.has(conv.id) && head.kind === 'message') return 'paused';
    if (conv.worktreeMissing) return 'worktree';
    if (!quotaOverride.has(conv.id)) {
      const qState = quotaState(head.context.agent, head.context.model);
      if (qState === 'blocked' || (qState === 'awaiting' && head.kind === 'message')) return 'quota';
    }
    if (folderConflict(conv, head.context.cwd)) return 'folder';
    if (state.conversations.filter(other => other.running).length >= maxActive) return 'slots';
    return '';
  }

  /** Start every queue head that may run now. Re-entrant calls collapse into one more pass. */
  async function pump() {
    if (adopting) return;
    if (pumping) { again = true; return; }
    pumping = true;
    try {
      do {
        again = false;
        const heads = new Map();
        for (const item of ordered(items)) {
          if (item.status === 'queued' && !heads.has(item.conversationId)) heads.set(item.conversationId, item);
        }
        for (const head of [...heads.values()].sort((a, b) => a.createdAt - b.createdAt)) {
          const conv = byConversation(head.conversationId);
          if (!conv || conv.archived || conv.deleting || holdReason(conv, head)) continue;
          if (!conv.loaded) await ensureLoaded(conv);
          // Loading history is an await: the chat, its folder, and the folder's owner are checked again.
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
   * @param {Conversation} conv @param {{prompt: string, titleText?: string, files?: string[], clientKey?: string, networkAccess?: boolean,
   *   kind?: TaskItem['kind'], priority?: number, context?: TaskContext}} input
   */
  async function submit(conv, { prompt, titleText = prompt, files = [], clientKey, kind = 'message', priority = 0, context, networkAccess = false }) {
    if (state.restoringQueue || !prompt.trim() || !conv.loaded || conv.archived || conv.deleting) return false;
    const captured = context ?? { ...captureContext(state, conv), ...(networkAccess ? { networkAccess: true } : {}) };
    const repo = getRepo();
    const chats = getChats();
    /** @type {TaskItem} */
    let item = {
      id: nextId('task'), conversationId: conv.id, kind, priority, prompt, titleText, files, context: captured,
      status: 'queued', createdAt: Date.now(), persisted: false, clientKey,
    };
    if (repo?.enqueueTurn && chats) {
      if (!conv.persisted && !conv.messages.length && !conv.customTitle) conv.title = titleFromPrompt(titleText);
      await ensureStoredConversation(store, chats, conv);
      const { item: row, created } = await repo.enqueueTurn({
        conversationId: conv.id, prompt, titleText, files, kind, priority, clientKey: clientKey ?? null,
        agent: captured.agent, model: captured.model ?? null, effort: captured.effort ?? null,
        permission: captured.permission, cwd: captured.cwd, remote: Boolean(captured.remote), networkAccess: captured.networkAccess === true, mcpAccess: captured.mcpAccess === true,
      });
      if (!created) return true;
      item = { ...fromRow(row), context: { ...captured, cwd: row.cwd } };
    }
    items.push(item);
    // A new prompt means the user has moved on from an interrupted turn, so its alert must clear.
    if (kind === 'message') clearInterrupted(conv.id);
    if (kind !== 'message') paused.delete(conv.id);
    // While Claude works, a new message joins the running turn instead of waiting for it to end.
    // Background tasks never join the running turn; they run independently.
    if (kind === 'message' && conv.running && !holdsBehind(item) && addToRunningTurn(conv, item)) return true;
    void pump();
    return true;
  }

  /**
   * Drop the interrupted alert of a chat: memory first, then the stored rows so a reload stays clear.
   * @param {string} conversationId
   */
  function clearInterrupted(conversationId) {
    const stale = interrupted.filter(entry => entry.conversationId === conversationId);
    if (!stale.length) return;
    interrupted = interrupted.filter(entry => entry.conversationId !== conversationId);
    for (const entry of stale) void getRepo()?.dismissInterrupted?.(entry.id)?.catch?.(() => {});
    store.notify();
  }

  /** Earlier queued messages of the chat keep their order: a later one does not jump ahead. */
  function holdsBehind(item) {
    return items.some(entry => entry !== item && entry.conversationId === item.conversationId
      && entry.status === 'queued' && entry.createdAt <= item.createdAt);
  }

  /** @param {Conversation} conv @param {TaskItem} item */
  function addToRunningTurn(conv, item) {
    if (item.context.networkAccess || item.context.mcpAccess || hasChatNetwork(conv, item.context) || hasChatMcp(conv, item.context) || item.files.length || !turns.input?.(conv, item.prompt, item.id, item.context.agent, item.context.permission)) return false;
    item.status = 'added';
    paused.delete(conv.id);
    store.notify();
    return true;
  }

  /** Whether a queued message of this chat can join the running turn now. @param {Conversation} conv */
  function canAdd(conv, item) {
    return Boolean(conv.running && !item.context.networkAccess && !item.context.mcpAccess && !hasChatNetwork(conv, item.context) && !hasChatMcp(conv, item.context) && !item.files.length && turns.canInput?.(conv, item.context.agent, item.context.permission));
  }

  /**
   * The agent has read an added message: it is part of the running turn now.
   * @param {Conversation} conv @param {string | null} id
   */
  function onInputRead(conv, id) {
    const item = items.find(entry => entry.status === 'added' && entry.conversationId === conv.id && (!id || entry.id === id));
    if (!item) return;
    items = items.filter(entry => entry !== item);
    if (item.persisted) void getRepo()?.completeQueued?.(item.id).catch(() => {});
    store.notify();
  }

  /** Queued items of one chat still bound to a specific folder. @param {string} conversationId @param {string} cwd */
  function queuedAt(conversationId, cwd) {
    return ordered(items.filter(item => item.conversationId === conversationId
      && item.status === 'queued' && item.context.cwd === cwd));
  }

  /**
   * Explicit worktree recovery: move queued items bound to the old folder into the origin.
   * SQLite is written first and in-memory contexts follow the rows the write returned.
   * @param {string} conversationId @param {string} fromCwd @param {string} toCwd
   */
  async function moveQueued(conversationId, fromCwd, toCwd) {
    const matching = queuedAt(conversationId, fromCwd);
    if (!matching.length) return 0;
    const repo = getRepo();
    if (repo?.retargetQueued) {
      const rows = await repo.retargetQueued({ conversationId, fromCwd, toCwd });
      if (!Array.isArray(rows)) throw new Error('Gagal memindahkan antrean ke folder asal.');
      const written = new Map(rows.map(row => [row.id, row]));
      for (const item of matching) {
        const row = written.get(item.id);
        if (item.persisted && row) item.context = { ...item.context, cwd: row.cwd ?? toCwd };
        else if (!item.persisted) item.context = { ...item.context, cwd: toCwd };
      }
      if (queuedAt(conversationId, fromCwd).length) throw new Error('Sebagian tugas masih memakai folder worktree lama.');
      store.notify();
      return rows.length;
    }
    for (const item of matching) item.context = { ...item.context, cwd: toCwd };
    store.notify();
    return matching.length;
  }

  /**
   * Explicit worktree recovery: cancel queued items bound to the old folder.
   * @param {string} conversationId @param {string} cwd
   */
  async function cancelQueuedAt(conversationId, cwd) {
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

  /** @param {string} id */
  async function cancel(id) {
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
   * @param {string} id
   */
  async function sendNow(id) {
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

  /** @param {string} conversationId */
  function resume(conversationId) {
    paused.delete(conversationId);
    void pump();
  }

  /** Try the next turn once even though quota data says the model is blocked or unconfirmed. */
  function retryQuota(conversationId) {
    quotaOverride.add(conversationId);
    void pump();
  }

  /**
   * Called by turns when a turn ends (or was already started elsewhere).
   * @param {Conversation} conv @param {ChatMessage | null} message
   * @param {{queueId?: string | null, skipped?: boolean}} info
   */
  function onSettled(conv, message, { queueId = null, skipped = false } = {}) {
    const item = items.find(entry => entry.status === 'running' && entry.conversationId === conv.id
      && (!queueId || entry.id === queueId));
    if (item) items = items.filter(entry => entry !== item);
    // Added messages the agent never read (stop, error) go back to the front of the queue.
    for (const entry of items) {
      if (entry.conversationId === conv.id && entry.status === 'added') entry.status = 'queued';
    }
    if (item?.persisted && !skipped) {
      const status = message?.status === 'done' ? 'done' : message?.status === 'stopped' ? 'stopped' : 'error';
      void getRepo()?.finishQueued(item.id, status).catch(() => {});
    }
    if (message?.question?.status === 'pending') {
      questionChats.add(conv.id);
      void persistQuestion(conv, message);
    }
    if (message && !skipped) notifyDone(conv, message);
    void pump();
  }

  /** @param {any} retry */
  function strip({ prompt: _p, files: _f, sessionId: _s, signal: _sig, planTasks: _t, networkAccess: _network, mcpAccess: _mcp, ...context }) {
    return context;
  }

  /**
   * The SQLite row of a pending question. Every attempt uses the same id, so a retry cannot store a second row.
   * @param {Conversation} conv @param {ChatMessage & {question?: any}} message
   */
  function questionRecord(conv, message) {
    return {
      id: message.question.id, conversationId: conv.id, prompt: message.question.prompt,
      options: message.question.options, context: message.retryContext ? strip(message.retryContext) : {},
    };
  }

  /**
   * Store the question row. Resolves true only when SQLite holds the row. A failed write is not
   * remembered as saved, so the next attempt tries again with the same id.
   * @param {Conversation} conv @param {ChatMessage & {question?: any}} message
   * @returns {Promise<boolean>}
   */
  function persistQuestion(conv, message) {
    const qid = message.question?.id;
    const repo = getRepo();
    if (!qid || !repo?.saveQuestion || storedQuestionIds.has(qid)) return Promise.resolve(true);
    const inFlight = questionSaves.get(qid);
    if (inFlight) return inFlight;
    const attempt = (async () => {
      try {
        await repo.saveQuestion(questionRecord(conv, message));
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
  async function storedQuestion(conv, message) {
    const rows = await getRepo()?.listQuestions?.(conv.id).catch(() => null);
    return Array.isArray(rows) ? rows.find(row => row.id === message.question?.id) ?? null : null;
  }

  /**
   * Take over the state SQLite already recorded for a question that another answer or dismissal settled.
   * @param {Conversation} conv @param {{status: string, answer?: string | null}} question @param {{status: string, answer?: string | null}} row
   */
  function adoptStoredQuestion(conv, question, row) {
    question.status = row.status;
    question.answer = row.answer ?? null;
    questionChats.delete(conv.id);
    store.notify();
    void pump();
  }

  /** @param {string | undefined} agent @param {string | undefined} model */
  function modelVariantsFor(agent, model) {
    if (!agent || !model) return undefined;
    const models = state.modelsByAgent?.[agent] ?? [];
    const entry = models.find(item => item.id === model || Object.values(item.variants ?? {}).includes(model));
    return entry?.variants;
  }

  /** Attachment copies referenced by an older stored user prompt. @param {string} text */
  function attachmentPaths(text) {
    const paths = [];
    for (const match of String(text ?? '').matchAll(/^Lampiran:[ \t]+(\/[^\n\r\0]+)[ \t]*$/gim)) {
      const path = match[1].trim();
      if (path && !paths.includes(path)) paths.push(path);
    }
    return paths;
  }

  /** Context of a failed turn reconstructed from the queue row linked to its assistant message. */
  async function linkedQueueRetryContext(conv, message) {
    const repo = getRepo();
    if (!repo || !message?.id) return null;
    try {
      let row = await repo.getQueueForMessage?.(message.storedId ?? message.id);
      if (!row && repo.listQueue) {
        const rows = await repo.listQueue({
          conversationId: conv.id, statuses: ['done', 'error', 'stopped', 'interrupted'],
        });
        row = rows?.find(entry => entry.assistantMessageId === (message.storedId ?? message.id));
      }
      if (!row || row.conversationId !== conv.id || typeof row.prompt !== 'string') return null;
      const item = fromRow(row);
      const variants = modelVariantsFor(item.context.agent, item.context.model);
      return retryFields({
        ...item.context, ...(variants ? { modelVariants: variants } : {}), prompt: row.prompt, files: item.files,
      });
    } catch {
      return null;
    }
  }

  /** Best-effort context for a legacy failure saved without metadata or a queue row. */
  function legacyRetryContext(conv, message) {
    const idx = conv.messages.indexOf(message);
    const prevUser = (idx > 0 ? conv.messages.slice(0, idx) : conv.messages)
      .findLast(item => item.role === 'user' && item.text?.trim());
    if (!prevUser?.text?.trim()) return null;
    const agent = message.agent || conv.activeAgent;
    return retryFields({
      prompt: prevUser.text, files: attachmentPaths(prevUser.text), agent,
      ...(message.model ? { model: message.model } : {}),
      ...(message.effort ? { effort: message.effort } : {}),
      permission: conv.activePermission || 'edit', cwd: conv.cwd || '~',
      ...(agent === 'agy' && conv.remote ? { remote: true } : {}),
    });
  }

  /**
   * Continue a chat whose CLI session no longer exists. The local history stays. The stale session
   * is ended in the store and forgotten here, so the retry starts a session from the summary that a
   * manual agent switch would build, and later resumes cannot reuse the stale id.
   * @param {Conversation} conv @param {ChatMessage} message
   */
  async function recoverSession(conv, message) {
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

  /**
   * Run a turn again on explicit user action (error, interrupted, or blocked with new permission).
   * @param {Conversation} conv @param {ChatMessage} message @param {{permission?: string, networkAccess?: boolean, mcpAccess?: boolean, background?: boolean, confirmContext?: boolean}} [override]
   */
  async function retry(conv, message, override = {}) {
    const pendingKey = `${conv.id}:${message.id}`;
    if (pendingRetries.has(pendingKey)) return false;
    if (override?.networkAccess && !message.networkIssue?.canRetry) return false;
    if (override?.mcpAccess && !message.mcpIssue?.canRetry) return false;
    pendingRetries.add(pendingKey);
    try {
      const { confirmContext = false, background = false, ...overrides } = override ?? {};
      let retryContext = retryFields(message.retryContext);
      if (!retryContext) retryContext = await linkedQueueRetryContext(conv, message);
      if (!retryContext && message.retryNeedsConfirmation) {
        retryContext = retryFields(legacyRetryContext(conv, message));
      }
      if (retryContext && message.retryNeedsConfirmation && !confirmContext) {
        onRetryNeedsConfirmation({ conv, message, context: retryContext, override: overrides });
        return false;
      }
      if (!retryContext) {
        const legacy = retryFields(legacyRetryContext(conv, message));
        if (!legacy) return false;
        if (!confirmContext) {
          onRetryNeedsConfirmation({ conv, message, context: legacy, override: overrides });
          return false;
        }
        retryContext = legacy;
      }
      const context = { ...strip(retryContext), ...overrides };
      const permissionRetry = overrides.permission === 'edit' && ['read-only', 'read'].includes(retryContext.permission)
        && message.blocked?.actions?.includes('change-permission');
      const approvedRetry = permissionRetry || overrides.networkAccess === true || overrides.mcpAccess === true;
      const keyPrefix = approvedRetry ? PERMISSION_RETRY_KEY : 'retry:';
      const accepted = await submit(conv, {
        prompt: retryContext.prompt, files: retryContext.files ?? [], kind: background ? 'background' : 'retry', context,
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
        if (message.blocked?.state === 'blocked') message.blocked = { ...message.blocked, state: /** @type {any} */ ('resolved') };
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

  /**
   * Answer a pending question once and continue the same session before ordinary messages.
   * @param {Conversation} conv @param {ChatMessage & {question?: any}} message @param {string} answer
   */
  async function answer(conv, message, answer) {
    const question = message.question;
    const text = answer.trim();
    if (!question || question.status !== 'pending' || !text) return false;
    question.status = 'answering';
    const context = message.retryContext ? strip(message.retryContext)
      : { agent: message.agent, model: message.model, effort: message.effort, permission: conv.activePermission, cwd: conv.cwd };
    const prompt = answerPrompt(question.prompt, text);
    const repo = getRepo();
    try {
      if (repo?.answerQuestion && question.id) {
        // Without a stored row no follow-up may be queued: the answer is retried by the user instead.
        if (!await persistQuestion(conv, message)) throw new Error(QUESTION_NOT_STORED);
        const row = await repo.answerQuestion(question.id, text, {
          conversationId: conv.id, prompt, titleText: text, agent: context.agent, model: context.model ?? null,
          effort: context.effort ?? null, permission: context.permission ?? 'edit', cwd: context.cwd || '~',
          remote: Boolean(context.remote),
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
        items.push({ ...fromRow(row), titleText: text, context: { ...context, cwd: row.cwd } });
      } else {
        items.push({ id: nextId('task'), conversationId: conv.id, kind: 'answer', priority: 1, prompt, titleText: text,
          files: [], context, status: 'queued', createdAt: Date.now(), persisted: false });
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
   * @param {Conversation} conv @param {ChatMessage & {question?: any}} message
   */
  async function dismissQuestion(conv, message) {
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
  async function restore() {
    const repo = getRepo();
    if (!repo?.recoverQueue) return;
    const live = new Set((await liveTurns().catch(() => [])).map(String));
    await repo.recoverQueue({ keep: [...live] });
    const rows = await repo.listQueue({ statuses: ['queued', 'interrupted', 'running'] });
    const running = rows.filter(row => row.status === 'running' && live.has(row.id)).map(fromRow);
    const pendingQuestions = await repo.listPendingQuestionChats();
    items = [...rows.filter(row => row.status === 'queued').map(fromRow), ...running];
    interrupted = rows.filter(row => row.status === 'interrupted').map(fromRow);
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
   * @param {TaskItem} item
   */
  async function adopt(item) {
    const conv = byConversation(item.conversationId);
    let started = false;
    try {
      if (conv && !conv.archived && !conv.deleting) {
        if (!conv.loaded) await ensureLoaded(conv);
        started = Boolean(turns.adopt?.(conv, /** @type {any} */ (item)));
      }
    } catch { started = false; }
    if (started) return;
    items = items.filter(entry => entry !== item);
    const repo = getRepo();
    // The host can no longer be followed here, so stop its process instead of leaving it unowned.
    await Promise.resolve(releaseTurn(item.id)).catch(() => {});
    await repo.recoverQueue({ keep: items.filter(entry => entry.status === 'running' && entry.persisted).map(entry => entry.id) });
    const rows = await repo.listQueue({ statuses: ['interrupted'] });
    interrupted = rows.map(fromRow);
    store.notify();
  }

  /**
   * Attach queue state to messages loaded from history: retry context for interrupted turns
   * and the answer state of questions.
   * @param {Conversation} conv
   */
  async function decorate(conv) {
    for (const item of interrupted.filter(entry => entry.conversationId === conv.id)) {
      const message = conv.messages.find(entry => entry.id === item.assistantMessageId);
      if (!message) continue;
      const variants = modelVariantsFor(item.context.agent, item.context.model);
      message.retryContext = /** @type {any} */ (retryFields({
        ...item.context, ...(variants ? { modelVariants: variants } : {}), prompt: item.prompt, files: item.files,
      }));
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
        if (row) {
          const item = fromRow(row);
          const variants = modelVariantsFor(item.context.agent, item.context.model);
          message.retryContext = /** @type {any} */ (retryFields({
            ...item.context, ...(variants ? { modelVariants: variants } : {}), prompt: row.prompt, files: item.files,
          }));
          // Link the interrupted row here too, so a later retry can clear its alert.
          if (row.status === 'interrupted') message.interruptedTaskId = row.id;
          continue;
        }
        const legacy = legacyRetryContext(conv, message);
        if (legacy) {
          message.retryContext = /** @type {any} */ (legacy);
          message.retryNeedsConfirmation = true;
        }
      }
    }
    const asked = conv.messages.filter(message => message.question?.id);
    if (!asked.length) return;
    const rows = await getRepo()?.listQuestions?.(conv.id).catch(() => []) ?? [];
    for (const message of asked) {
      const row = rows.find(entry => entry.id === message.question.id);
      if (row) {
        Object.assign(message.question, { status: row.status, answer: row.answer });
        if (row.status === 'pending') questionChats.add(conv.id);
        continue;
      }
      // The question text survived but its row did not: store it again so the chat stays on hold.
      if (message.question.status === 'pending') {
        await persistQuestion(conv, message);
        questionChats.add(conv.id);
      }
    }
  }

  return {
    submit, cancel, sendNow, onInputRead, canAdd, resume, retryQuota, retry, recoverSession, answer, dismissQuestion, restore, decorate, onSettled, pump,
    queuedAt, moveQueued, cancelQueuedAt,
    /** @param {string} conversationId */
    queued: conversationId => ordered(items.filter(item => item.conversationId === conversationId && item.status === 'queued')),
    /** Messages added to the running turn that the agent has not read yet. */
    added: conversationId => items.filter(item => item.conversationId === conversationId && item.status === 'added'),
    all: () => ordered(items),
    interruptedFor: conversationId => interrupted.filter(item => item.conversationId === conversationId),
    isPaused: conversationId => paused.has(conversationId) && items.some(item => item.conversationId === conversationId && item.status === 'queued'),
    hasQuestion: conversationId => questionChats.has(conversationId),
    holdReason, folderConflict,
  };
}
