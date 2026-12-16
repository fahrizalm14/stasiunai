// Connect the task queue, worktrees, interactive questions, and permission recovery to the app shell.

import { getAgentLabel } from './agents.js';
import { createQueueStrip, taskStatus } from './task-panel.js';
import { createTaskQueue } from './task-queue.js';
import { createTurnDock } from './turn-dock.js';
import { createWorktreeDialog } from './worktree-dialog.js';
import { createWorktreePill } from './worktree-pill.js';
import { createWorktrees } from './worktrees.js';

/** @typedef {import('./state.js').Conversation} Conversation */

/**
 * @param {{
 *   store: ReturnType<import('./state.js').createStore>,
 *   getTurns: () => ReturnType<typeof import('./turns.js').createChatTurns>,
 *   persistence: ReturnType<typeof import('./persist.js').createPersistence>,
 *   quota: ReturnType<typeof import('../core/quota.js').createQuotaStore>,
 *   getPlatform: () => import('../platform/contract.js').Platform | null,
 *   onWorkdirChange?: (conv: Conversation) => void,
 * }} deps
 */
export function createTaskFeatures({ store, getTurns, persistence, quota, getPlatform, onWorkdirChange }) {
  let toast = (_message, _options) => {};
  /** @type {WeakMap<Conversation, string>} */
  const backgroundOutcomes = new WeakMap();
  const turnsProxy = /** @type {any} */ ({
    send: (...args) => getTurns().send(...args),
    stop: conv => getTurns().stop(conv),
    input: (...args) => getTurns().input(...args),
    canInput: (...args) => getTurns().canInput(...args),
  });

  /** Desktop notification when a background chat finishes, needs an answer, or is blocked. */
  function notifyDone(conv, message) {
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    if (conv.id === store.state.activeConversationId && visible) {
      backgroundOutcomes.delete(conv);
      return;
    }
    const agent = getAgentLabel(message.agent ?? conv.activeAgent);
    const outcome = message.question?.status === 'pending' ? 'butuh jawaban'
      : message.blocked?.state === 'blocked' ? 'terblokir oleh izin'
        : message.status === 'done' ? 'selesai' : message.status === 'stopped' ? 'dihentikan' : 'gagal';
    if (message.question?.status === 'pending') backgroundOutcomes.delete(conv);
    else backgroundOutcomes.set(conv, `${agent} ${outcome}`);
    void getPlatform()?.app?.notify?.(`${agent} ${outcome}: ${conv.title}`)?.catch?.(() => {});
  }

  const queue = createTaskQueue({
    store, turns: turnsProxy,
    getRepo: () => persistence.getRepo(), getChats: () => persistence.getChatsService(),
    quotaState: (agent, model) => quota.status(/** @type {any} */ (agent), model ?? '').state,
    ensureLoaded: conv => persistence.ensureLoaded(conv),
    notifyDone,
  });
  const worktrees = createWorktrees({
    store, getPlatform, getRepo: () => persistence.getRepo(), getChats: () => persistence.getChatsService(),
    hasQueuedWork: conv => queue.queued(conv.id).length > 0,
    onWorkdirChange: conv => {
      onWorkdirChange?.(conv);
      void queue.pump();
    },
  });

  /** Stop the running turn of any chat (sidebar row menu). @param {string} id */
  function stopConversation(id) {
    const conv = store.state.conversations.find(item => item.id === id);
    if (conv) getTurns().stop(conv);
  }

  const queueStrip = createQueueStrip({
    onCancel: id => void queue.cancel(id),
    onSendNow: id => void queue.sendNow(id).catch(() => toast('Gagal mengirim pesan sekarang.', { tone: 'error' })),
    onResume: id => queue.resume(id),
    onRetryQuota: id => queue.retryQuota(id),
  });
  /** @type {ReturnType<typeof createWorktreePill> | null} */
  let worktreePill = null;
  /** @type {ReturnType<typeof createTurnDock> | null} */
  let turnDock = null;

  /** @param {string} messageId */
  function findMessage(messageId) {
    const conv = store.getActiveConversation();
    return { conv, message: conv.messages.find(item => item.id === messageId) };
  }

  /**
   * Composer send: create the chosen worktree first, then queue the message for this chat.
   * @param {Conversation} conv @param {{prompt: string, titleText?: string, files?: string[]}} input
   */
  async function submit(conv, input) {
    await worktrees.prepare(conv);
    await worktrees.check(conv);
    return queue.submit(conv, input);
  }

  const messageHandlers = {
    /** @param {string} messageId */
    onRetry(messageId) {
      const { conv, message } = findMessage(messageId);
      if (message) {
        void queue.retry(conv, message, { permission: conv.activePermission })
          .catch(() => toast('Gagal mengantrekan percobaan ulang.', { tone: 'error' }));
      }
    },
    /** @param {string} messageId @param {string} answer */
    async onAnswerQuestion(messageId, answer) {
      const { conv, message } = findMessage(messageId);
      if (!message) return false;
      const accepted = await queue.answer(conv, message, answer);
      store.notify();
      return accepted;
    },
    /** @param {string} messageId */
    onDismissQuestion(messageId) {
      const { conv, message } = findMessage(messageId);
      if (message) void queue.dismissQuestion(conv, message).then(() => store.notify());
    },
    /** @param {string} messageId @param {string} action */
    async onRecoverPermission(messageId, action) {
      const { conv, message } = findMessage(messageId);
      if (!message) return;
      if (action === 'edit' || action === 'full') {
        if (message.blocked?.state !== 'blocked') return;
        const previousBlocked = message.blocked;
        const previousPerm = conv.activePermission;
        conv.activePermission = action;
        message.blocked = { ...previousBlocked, state: 'resolved' };
        store.notify();
        const label = action === 'full' ? 'Akses penuh' : 'Edit di folder';
        try {
          const accepted = await queue.retry(conv, message, { permission: action });
          if (accepted) {
            toast(`Izin diubah ke ${label} dan percobaan ulang dimulai.`);
          } else {
            conv.activePermission = previousPerm;
            message.blocked = previousBlocked;
            store.notify();
          }
        } catch {
          conv.activePermission = previousPerm;
          message.blocked = previousBlocked;
          store.notify();
          toast('Gagal memulai percobaan ulang.', { tone: 'error' });
        }
        return;
      }
      const platform = getPlatform();
      if (!platform) return;
      const next = await platform.requestAccess();
      store.state.accessState = next;
      store.notify();
      return next;
    },
  };

  return {
    queue, worktrees, queueStrip, messageHandlers, submit, stopConversation,
    getTaskRows() {
      return store.state.conversations.flatMap(conv => {
        if (conv.archived || conv.deleting) return [];
        const status = taskStatus(conv, queue);
        if (status) {
          const queued = status.queued ? ` · ${status.queued} pesan` : '';
          return [{ id: conv.id, title: conv.title, status: status.label + queued }];
        }
        const outcome = backgroundOutcomes.get(conv);
        return outcome ? [{ id: conv.id, title: conv.title, status: outcome }] : [];
      });
    },
    /**
     * Put the worktree pill next to the composer's folder pill.
     * @param {{ slot: HTMLElement, popover: any, host: HTMLElement }} mount
     */
    mountWorktreePill({ slot, popover, host }) {
      worktreePill = createWorktreePill({
        worktrees, popover, dialog: createWorktreeDialog(host), toast: (message, options) => toast(message, options),
      });
      slot.append(worktreePill.el);
      return worktreePill;
    },
    /** Put the Antigravity-style interactive turn prompt dock above the composer card. @param {HTMLElement} slot */
    mountTurnDock(slot) {
      turnDock = createTurnDock(messageHandlers);
      slot.append(turnDock.el);
      return turnDock;
    },
    /** @param {(message: string, options?: object) => void} fn */
    setToast(fn) { toast = fn; },
    /** Render queue-related views for the active conversation. @param {Conversation} conv */
    render(conv) {
      queueStrip.render(conv, queue);
      worktreePill?.render(conv);
      turnDock?.render(conv);
      // Inspect again when the platform becomes ready or the chat's folder changes (new and ongoing chats).
      // Worktrees are saved with the chat, so they are offered only when stored history is available.
      if (persistence.getRepo() && conv.loaded && !conv.worktree && !conv.running && conv.gitBaseFor !== (conv.cwd || '~')) {
        void worktrees.inspect(conv);
      }
    },
    /** @param {any} repo */
    async onStorageReady(repo) {
      await quota.attachRepo(repo);
      await queue.restore();
      for (const conv of store.state.conversations) if (conv.worktree) void worktrees.check(conv);
    },
    /** @param {Conversation} conv */
    async onConversationLoaded(conv) {
      await queue.decorate(conv);
      await worktrees.check(conv);
    },
  };
}
