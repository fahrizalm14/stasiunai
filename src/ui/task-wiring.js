// Connect the task queue, worktrees, interactive questions, and permission recovery to the app shell.

import { setChatNetwork } from './chat-network.js';
import { setChatMcp } from './chat-mcp.js';
import { canGrantTurnMcp } from '../core/turn-mcp.js';
import { normalizeWorkFolder } from '../core/background-work.js';
import { canGrantTurnNetwork } from '../core/turn-network.js';
import { t } from '../core/i18n/index.js';
import { getAgentLabel } from './agents.js';
import { createQueueStrip } from './task-panel.js';
import { createTaskQueue } from './task-queue.js';
import { activeTurnPrompt, createTurnDock } from './turn-dock.js';
import { createWorktreeDialog } from './worktree-dialog.js';
import { createWorktreePill } from './worktree-pill.js';
import { createWorktrees } from './worktrees.js';
import { createResumePill } from './resume-pill.js';
import { readSessionForImport, scanAgySessions, scanClaudeSessions, scanCodexSessions } from '../core/cli-sessions/scan.js';

/** @typedef {import('./state.js').Conversation} Conversation */

/**
 * @param {{
 *   store: ReturnType<typeof import('./state.js').createStore>,
 *   getTurns: () => ReturnType<typeof import('./turns.js').createChatTurns>,
 *   persistence: ReturnType<typeof import('./persist.js').createPersistence>,
 *   quota: ReturnType<typeof import('../core/quota.js').createQuotaStore>,
 *   getPlatform: () => import('../core/agents/common.js').HostPlatform | null,
 *   onWorkdirChange?: (conv: Conversation) => void,
 *   compactChat?: (conv: Conversation) => Promise<boolean | null>,
 * }} deps
 */
export function createTaskFeatures({ store, getTurns, persistence, quota, getPlatform, onWorkdirChange, compactChat }) {
  /** @type {(message: string, options?: any) => void} */
  let toast = (_message, _options) => {};
  let notificationOffered = false;
  const turnsProxy = /** @type {any} */ ({
    send: (...args) => /** @type {any} */ (getTurns()).send(...args),
    stop: conv => getTurns().stop(conv),
    adopt: (...args) => /** @type {any} */ (getTurns()).adopt(...args),
    input: (...args) => /** @type {any} */ (getTurns()).input(...args),
    canInput: (...args) => /** @type {any} */ (getTurns()).canInput(...args),
    folderOwner: (...args) => /** @type {any} */ (getTurns()).folderOwner(...args),
    answerApproval: (...args) => /** @type {any} */ (getTurns()).answerApproval(...args),
  });

  /**
   * Whether the user is actually looking at this chat right now. A visible document can still
   * belong to an unfocused window, so the document must also report focus when supported.
   * @param {Conversation} conv
   */
  function isChatSeen(conv) {
    if (conv.id !== store.state.activeConversationId) return false;
    if (typeof document === 'undefined') return true;
    const visibility = document.visibilityState;
    if (visibility === 'hidden' || (visibility && visibility !== 'visible')) return false;
    if (typeof document.hasFocus === 'function') {
      try { return document.hasFocus() === true; } catch { return false; }
    }
    return true;
  }

  /** Notify when a turn needs a decision, or when a result arrives outside the chat in view. */
  function notifyDone(conv, message) {
    if (conv.deleting) return;
    const prompt = activeTurnPrompt(conv);
    const turnRequest = prompt?.message === message && (
      prompt.kind === 'question' || prompt.kind === 'mcp' ||
      (prompt.kind === 'network' && message.networkIssue?.canRetry) ||
      (prompt.kind === 'blocked' && message.blocked.actions?.some(action =>
        action === 'change-permission' || action === 'manage-desktop'))
    );
    const seen = isChatSeen(conv);
    if (seen && !turnRequest) return;
    const agent = getAgentLabel(message.agent ?? conv.activeAgent);
    const outcome = message.question?.status === 'pending' ? 'butuh jawaban'
      : turnRequest ? 'butuh izin'
      : message.blocked?.state === 'blocked' ? 'terblokir oleh izin'
        : message.status === 'done' ? 'selesai' : message.status === 'stopped' ? 'dihentikan' : 'gagal';
    const text = `${agent} ${outcome}: ${conv.title}`;
    if (seen) toast(text, { turnRequest });
    else notify(text, turnRequest);
  }

  function notify(text, turnRequest = false) {
    const platform = getPlatform();
    const options = turnRequest ? { turnRequest } : undefined;
    void (async () => {
      let shown = false;
      try { shown = /** @type {unknown} */ (await platform?.app?.notify?.(text)) === true; } catch { /* Use the in-app fallback. */ }
      if (shown) {
        if (turnRequest) toast(text, { turnRequest });
        return;
      }
      const app = /** @type {any} */ (platform?.app);
      let access = 'unavailable';
      try { access = await app?.notificationAccessState?.() ?? 'unavailable'; } catch { /* Use a plain toast. */ }
      if (!notificationOffered && access === 'prompt' && app?.requestNotificationAccess) {
        notificationOffered = true;
        toast(`${text}. Izinkan notifikasi agar kabar tugas tampil saat aplikasi di latar belakang.`, {
          ...options, actionLabel: 'Izinkan', onAction: () => { void app.requestNotificationAccess(); },
        });
      } else toast(text, options);
    })();
  }

  const queue = createTaskQueue({
    store, turns: turnsProxy,
    getRepo: () => persistence.getRepo(), getChats: () => persistence.getChatsService(),
    quotaState: (agent, model) => quota.status(/** @type {any} */ (agent), model ?? '').state,
    ensureLoaded: conv => persistence.ensureLoaded(conv),
    // Turns the host still owns after a reload (bridge sessions); the desktop host has none.
    liveTurns: async () => (await /** @type {any} */ (getPlatform())?.sessions?.list?.() ?? [])
      .filter(session => session.state === 'running' || session.state === 'exited').map(session => session.id),
    releaseTurn: id => /** @type {any} */ (getPlatform())?.sessions?.kill?.(id, 'SIGKILL'),
    notifyDone,
    onRetryNeedsConfirmation({ conv, message, context, override }) {
      const folder = context?.cwd || conv.cwd || '~';
      const files = context?.files?.length ? ` ${context.files.length} lampiran asal akan disertakan.` : '';
      toast(`Folder asli giliran ini tidak diketahui. Jalankan ulang di ${folder}?${files}`, {
        tone: 'warning', actionLabel: 'Tetap jalankan', ms: 15000,
        onAction: () => {
          void queue.retry(conv, message, { ...override, confirmContext: true })
            .catch(() => toast('Gagal mengantrekan percobaan ulang.', { tone: 'error' }));
        },
      });
    },
  });
  const worktrees = createWorktrees({
    store, getPlatform, getRepo: () => persistence.getRepo(), getChats: () => persistence.getChatsService(),
    hasQueuedWork: conv => queue.queued(conv.id).length > 0,
    queue,
    onWorkdirChange: conv => {
      onWorkdirChange?.(conv);
      void queue.pump();
    },
  });

  /**
   * CLI sessions the Resume pill can show: only the chat's folder (`~` when none), and never a session
   * that is already attached to a chat.
   * @param {string} agent @param {string} cwd
   */
  async function listCliSessions(agent, cwd) {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    const attached = new Set(await persistence.getRepo()?.listAgentSessionIds(agent) ?? []);
    const options = { cwd, exclude: attached };
    if (agent === 'claude') return scanClaudeSessions(platform, options);
    if (agent === 'codex') return scanCodexSessions(platform, options);
    if (agent === 'agy') return scanAgySessions(platform, options);
    return [];
  }

  /** Read a listed session and attach it to an empty chat. @param {Conversation} conv @param {any} item */
  async function importSessionInto(conv, item) {
    const platform = getPlatform();
    if (!platform) return false;
    const detail = await readSessionForImport(platform, item);
    return persistence.importCliSession(conv, { item, cwd: detail.cwd || item.cwd, messages: detail.messages });
  }

  /** Stop the running turn of any chat (sidebar row menu). @param {string} id */
  function stopConversation(id) {
    const conv = store.state.conversations.find(item => item.id === id);
    if (conv) getTurns().stop(conv);
  }

  /** Worktree offer dismissed per chat for the current queued head, so "Tunggu" stays until a new message. */
  const waitWorktree = new Map();
  /** @param {Conversation} conv @param {string | undefined} cwd */
  function queuedHeadKey(conv, cwd) {
    const head = queue.queued(conv.id)[0];
    return head && head.kind === 'message' && (head.context.cwd || '~') === (cwd || '~') ? `${head.id}:${cwd}` : '';
  }
  /** @param {Conversation} conv */
  function shouldOfferWorktree(conv) {
    if (conv.worktree || conv.messages.length || queue.holdReason(conv) !== 'folder') return false;
    const cwd = conv.cwd || '~';
    const key = queuedHeadKey(conv, cwd);
    if (!key || waitWorktree.get(conv.id) === key) return false;
    return worktrees.canStartInWorktree(conv);
  }
  /** @param {{ path: string, dirty: boolean, carried?: boolean }} result @param {string} message */
  function announceWorktree(result, message) {
    const note = result.dirty && !result.carried ? ' Perubahan yang belum di-commit tetap di folder asal.'
      : result.carried ? ' Perubahan lokal yang belum di-commit ikut dibawa ke worktree.' : '';
    toast(`${message}${note}`, { tone: 'success' });
  }
  /** @param {string} id */
  async function startWorktreeFromQueue(id) {
    const conv = store.state.conversations.find(item => item.id === id);
    if (!conv) return;
    try {
      const result = await worktrees.startInNewWorktree(conv);
      announceWorktree(result, 'Chat sekarang bekerja di worktree baru.');
    } catch (error) {
      toast(`Gagal membuat worktree. ${error?.message ?? ''}`.trim(), { tone: 'error' });
    }
  }

  const queueStrip = createQueueStrip({
    onCancel: id => void queue.cancel(id),
    onSendNow: id => void queue.sendNow(id).catch(() => toast('Gagal mengirim pesan sekarang.', { tone: 'error' })),
    onResume: id => queue.resume(id),
    onRetryQuota: id => queue.retryQuota(id),
    shouldOfferWorktree,
    onWorktree: id => void startWorktreeFromQueue(id),
    onWait: id => {
      const conv = store.state.conversations.find(item => item.id === id);
      const key = conv ? queuedHeadKey(conv, conv.cwd || '~') : '';
      if (key) waitWorktree.set(id, key);
      store.notify();
    },
  });
  /** @type {ReturnType<typeof createWorktreePill> | null} */
  let worktreePill = null;
  let resumePill = null;
  /** @type {ReturnType<typeof createTurnDock> | null} */
  let turnDock = null;

  /** @param {string} messageId */
  function findMessage(messageId) {
    const conv = store.getActiveConversation();
    return { conv, message: conv.messages.find(item => item.id === messageId) };
  }

  /**
   * Composer send: create the chosen worktree first, then queue the message for this chat.
   * A project with "auto" policy starts a draft chat in a new worktree when its folder is busy.
   * @param {Conversation} conv @param {{prompt: string, titleText?: string, files?: string[]}} input
   */
  async function submit(conv, input) {
    // The commit the chat starts from is taken before any worktree is made, and kept with the chat.
    if (!conv.messages.length && !conv.chatBaseHead) {
      const start = await worktrees.startCommit(conv);
      if (start) {
        conv.chatBaseHead = start.head;
        await persistence.setChatBaseHead?.(conv);
      }
    }
    const prepared = await worktrees.prepare(conv);
    if (prepared) announceWorktree(prepared, 'Chat sekarang bekerja di worktree baru.');
    await worktrees.check(conv);
    const policy = store.state.projects.find(project => project.id === conv.projectId)?.worktreePolicy ?? 'ask';
    if (policy === 'auto' && !conv.worktree && !conv.messages.length && queue.folderConflict(conv)) {
      const base = conv.gitBase ?? await worktrees.inspect(conv).catch(() => null);
      if (base) {
        try {
          const result = await worktrees.startInNewWorktree(conv);
          announceWorktree(result, 'Chat berjalan di worktree baru karena folder sedang dipakai chat lain.');
        } catch (error) {
          toast(`Worktree otomatis gagal dibuat. ${error?.message ?? ''}`.trim(), { tone: 'error' });
        }
      }
    }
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
    /** @param {string} messageId @param {string} approvalId @param {boolean} allow */
    onAnswerApproval(messageId, approvalId, allow) {
      const { conv, message } = findMessage(messageId);
      if (!message || !conv) return false;
      const accepted = turnsProxy.answerApproval(conv, approvalId, allow);
      store.notify();
      return accepted;
    },
    /** @param {string} messageId */
    onDismissQuestion(messageId) {
      const { conv, message } = findMessage(messageId);
      if (message) {
        void queue.dismissQuestion(conv, message)
          .catch(error => toast(error?.message || 'Pertanyaan belum bisa dilewati. Coba lagi.', { tone: 'error' }))
          .finally(() => store.notify());
      }
    },
    /** @param {string} messageId */
    async onDenyNetwork(messageId) {
      const { conv, message } = findMessage(messageId);
      if (!message?.networkIssue || conv.running) return false;
      await persistence.getRepo()?.dismissNetworkIssue(message.storedId ?? messageId);
      delete message.networkIssue;
      store.notify();
      return true;
    },
    /** @param {string} messageId */
    async onDenyMcp(messageId) {
      const { conv, message } = findMessage(messageId);
      if (!message?.mcpIssue || conv.running) return false;
      await persistence.getRepo()?.dismissMcpIssue(message.storedId ?? messageId);
      delete message.mcpIssue;
      store.notify();
      return true;
    },
    async onRecoverMcp(messageId, scope = 'turn') {
      const { conv, message } = findMessage(messageId);
      if (!message?.mcpIssue?.canRetry || message.status === 'superseded' || conv.running) return false;
      const context = message.retryContext;
      if (!context || !canGrantTurnMcp(context)) {
        toast('Izin MCP tidak tersedia untuk agen atau mode giliran ini.', { tone: 'error' });
        return false;
      }
      try {
        const accepted = await queue.retry(conv, message, { mcpAccess: true });
        if (accepted) {
          if (scope === 'chat') setChatMcp(conv, context);
          store.notify();
        }
        return accepted;
      } catch {
        toast('Gagal mengantrekan percobaan ulang dengan MCP.', { tone: 'error' });
        return false;
      }
    },
    async onRecoverNetwork(messageId, scope = 'turn') {
      const { conv, message } = findMessage(messageId);
      if (!message?.networkIssue?.canRetry || message.status === 'superseded' || conv.running) return false;
      const context = message.retryContext;
      const protectWrites = Boolean(conv.worktree && normalizeWorkFolder(context?.cwd) === normalizeWorkFolder(conv.worktree.path));
      if (!context || !canGrantTurnNetwork({ ...context, protectWrites })) {
        toast('Izin jaringan tidak tersedia untuk folder atau mode giliran ini.', { tone: 'error' });
        return false;
      }
      try {
        const accepted = await queue.retry(conv, message, { networkAccess: true });
        if (accepted) {
          if (scope === 'chat') setChatNetwork(conv, context);
          store.notify();
        }
        return accepted;
      } catch {
        toast('Gagal mengantrekan percobaan ulang dengan jaringan.', { tone: 'error' });
        return false;
      }
    },
    /** @param {string} messageId */
    async onRunInBackground(messageId) {
      const { conv, message } = findMessage(messageId);
      if (!message?.retryContext || message.status === 'superseded' || conv.running) return;
      try {
        // Retry with a flag to run in background (non-blocking)
        const accepted = await queue.retry(conv, message, { permission: conv.activePermission, background: true });
        if (accepted) {
          toast('Dikirim ke antrean latar belakang.', { tone: 'success' });
          store.notify();
        }
      } catch {
        toast('Gagal mengantrekan ke latar belakang.', { tone: 'error' });
      }
    },
    /**
     * @param {string} messageId @param {string} action
     * @param {'turn' | 'chat'} [scope] "turn" retries with the new permission only; "chat" keeps it for the chat.
     * @param {{compact?: boolean}} [options] Compact the session first, so the retry does not rewrite its whole cache.
     */
    async onRecoverPermission(messageId, action, scope = 'turn', { compact = false } = {}) {
      const { conv, message } = findMessage(messageId);
      if (!message) return;
      if (action === 'edit') {
        if (conv.running || message.status === 'superseded' || message.blocked?.state !== 'blocked'
          || !message.blocked.actions?.includes('change-permission')) return;
        const previousBlocked = message.blocked;
        const forChat = scope === 'chat';
        message.blocked = { ...previousBlocked, state: 'resolved' };
        store.notify();
        const label = 'Auto';
        try {
          if (compact) {
            toast(t('mode_switch.compacting'), { ms: 60_000 });
            const compacted = await compactChat?.(conv);
            if (!compacted || conv.running) {
              // A failed compaction already explained itself; the user chooses again.
              if (compacted !== false) toast(t('mode_switch.compact_skipped'), { tone: 'warning' });
              message.blocked = previousBlocked;
              store.notify();
              return;
            }
          }
          // The retry carries the permission itself, so the chat's saved permission only changes when accepted.
          const accepted = await queue.retry(conv, message, { permission: action });
          if (accepted) {
            if (forChat) await persistence.setConversationPermission(conv, action);
            toast(`Izin ${forChat ? 'chat ini' : 'giliran ini'} diubah ke ${label} dan percobaan ulang dimulai.`);
          } else {
            toast('Percobaan ulang belum bisa dimulai. Coba lagi.', { tone: 'error' });
            message.blocked = previousBlocked;
            store.notify();
          }
        } catch {
          message.blocked = previousBlocked;
          store.notify();
          toast('Gagal memulai percobaan ulang.', { tone: 'error' });
        }
        return;
      }
      const platform = getPlatform();
      if (!platform) return;
      if (action !== 'manage-desktop' || !message.blocked?.actions?.includes(action)) return;
      const next = await platform.requestAccess().catch(() => {
        toast('Gagal meminta akses desktop. Coba lagi.', { tone: 'error' });
        return null;
      });
      if (!next) return;
      store.state.accessState = next;
      store.notify();
      return next;
    },
  };

  /**
   * Settle the finished turn, pump the queue, and clean up its worktree when it is safe.
   * @param {Conversation} conv @param {any} message @param {any} info
   */
  function onTurnSettled(conv, message, info) {
    queue.onSettled(conv, message, info);
    void worktrees.cleanupAfterTurn(conv);
  }

  return {
    queue, worktrees, queueStrip, messageHandlers, submit, stopConversation, onTurnSettled,
    /**
     * Track a settled background subtask. Its steps already update the Work Block and storage;
     * the main turn result owns user notifications, so no separate desktop/toast notice is sent.
     * @param {Conversation} conv @param {{ title: string, state: string, backgroundInterrupted?: boolean }} _step
     */
    notifyBackgroundSettled(conv, _step) {
      if (conv.deleting) return;
      // A background subtask may have kept the worktree busy when the turn settled or the chat was archived.
      void worktrees.cleanupAfterTurn(conv);
    },
    /**
     * A permission request waits for the user until answered.
     * @param {Conversation} conv @param {{ tool: string }} request
     */
    notifyApproval(conv, request) {
      if (conv.deleting) return;
      const text = `${getAgentLabel(conv.activeAgent)} butuh izin (${request.tool}): ${conv.title}`;
      if (isChatSeen(conv)) toast(text, { turnRequest: true });
      else notify(text, true);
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
    /**
     * Put the Resume pill next to the folder and worktree pills on the chat start screen.
     * @param {{ slot: HTMLElement }} mount
     */
    mountResumePill({ slot }) {
      resumePill = createResumePill({
        listSessions: listCliSessions,
        importSession: importSessionInto,
        toast: (message, options) => toast(message, options),
      });
      slot.append(resumePill.el);
      return resumePill;
    },
    /** @param {HTMLElement} slot @param {HTMLElement} pillSlot */
    mountTurnDock(slot, pillSlot) {
      turnDock = createTurnDock(messageHandlers);
      slot.append(turnDock.el);
      pillSlot.append(turnDock.networkPill);
      return turnDock;
    },
    /** @param {(message: string, options?: object) => void} fn */
    setToast(fn) { toast = fn; },
    /** Render queue-related views for the active conversation. @param {Conversation} conv */
    render(conv) {
      queueStrip.render(conv, queue);
      worktreePill?.render(conv);
      resumePill?.render(conv);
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
      // Mark missing worktrees before restoring and pumping the queue.
      await Promise.all(store.state.conversations.filter(conv => conv.worktree).map(conv => worktrees.check(conv)));
      await queue.restore();
    },
    /** @param {Conversation} conv */
    async onConversationLoaded(conv) {
      await queue.decorate(conv);
      await worktrees.check(conv);
    },
  };
}
