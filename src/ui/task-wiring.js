// Connect the task queue, worktrees, interactive questions, and permission recovery to the app shell.

import { getAgentLabel } from './agents.js';
import { createQueueStrip } from './task-panel.js';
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
  let notificationOffered = false;
  const turnsProxy = /** @type {any} */ ({
    send: (...args) => getTurns().send(...args),
    stop: conv => getTurns().stop(conv),
    input: (...args) => getTurns().input(...args),
    canInput: (...args) => getTurns().canInput(...args),
  });

  /** Desktop notification when a background chat finishes, needs an answer, or is blocked. */
  function notifyDone(conv, message) {
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    if (conv.id === store.state.activeConversationId && visible) return;
    const agent = getAgentLabel(message.agent ?? conv.activeAgent);
    const outcome = message.question?.status === 'pending' ? 'butuh jawaban'
      : message.blocked?.state === 'blocked' ? 'terblokir oleh izin'
        : message.status === 'done' ? 'selesai' : message.status === 'stopped' ? 'dihentikan' : 'gagal';
    notify(`${agent} ${outcome}: ${conv.title}`);
  }

  function notify(text) {
    const platform = getPlatform();
    void (async () => {
      let shown = false;
      try { shown = (await platform?.app?.notify?.(text)) === true; } catch { /* Use the in-app fallback. */ }
      if (shown) return;
      const app = /** @type {any} */ (platform?.app);
      let access = 'unavailable';
      try { access = await app?.notificationAccessState?.() ?? 'unavailable'; } catch { /* Use a plain toast. */ }
      if (!notificationOffered && access === 'prompt' && app?.requestNotificationAccess) {
        notificationOffered = true;
        toast(`${text}. Izinkan notifikasi agar kabar tugas tampil saat aplikasi di latar belakang.`, {
          actionLabel: 'Izinkan', onAction: () => { void app.requestNotificationAccess(); },
        });
      } else toast(text);
    })();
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
    /** @param {string} messageId */
    onRecoverSession(messageId) {
      const { conv, message } = findMessage(messageId);
      if (!message) return;
      void queue.recoverSession(conv, message)
        .then(started => { if (!started) toast('Sesi baru belum bisa dimulai sekarang. Coba lagi setelah giliran selesai.'); })
        .catch(() => toast('Gagal memulai sesi baru.', { tone: 'error' }));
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
    /** @param {Conversation} conv @param {{ title: string, state: string, backgroundInterrupted?: boolean }} step */
    notifyBackgroundSettled(conv, step) {
      if (conv.deleting) return;
      const status = step.backgroundInterrupted ? 'tidak dapat dipantau lagi' : step.state === 'done' ? 'selesai' : 'gagal';
      notify(`Subtask ${status}: ${step.title} · ${conv.title}`);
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
