// Connect the task queue, worktrees, interactive questions, and permission recovery to the app shell.

import { isFreeChat } from './free-chat.js';
import { setChatNetwork } from './chat-network.js';
import { setChatMcp } from './chat-mcp.js';
import { canGrantTurnMcp } from '../core/turn-mcp.js';
import { normalizeWorkFolder } from '../core/background-work.js';
import { canGrantTurnNetwork } from '../core/turn-network.js';
import { t } from '../core/i18n/index.js';
import { canAutoAsk } from './auto-ask.js';
import { getAgentLabel } from './agents.js';
import { createQueueStrip } from './task-panel.js';
import { evaluateScopeSupport, resolveFolderScope } from '../core/folder-scope.js';
import { createTaskQueue, type SubmitInput, type TaskTurns } from './task-queue.js';
import { activeTurnPrompt, createTurnDock, type TurnDockHandlers } from './turn-dock.js';
import { createWorktreeDialog } from './worktree-dialog.js';
import { createWorktreePill } from './worktree-pill.js';
import { createWorktrees } from './worktrees.js';
import { createResumePill, type ResumePill } from './resume-pill.js';
import { readSessionForImport, scanAgySessions, scanClaudeSessions, scanCodexSessions, type CliSessionItem } from '../core/cli-sessions/scan.js';
import type { createChatTurns } from './turns.js';
import type { createPersistence } from './persist.js';
import type { createQuotaStore } from '../core/quota.js';
import type { Platform } from '../platform/contract.js';
import type { HostPlatform } from '../core/agents/common.js';
import type { ChatMessage, Conversation, Store } from './state.js';
import type { ToastTone } from './toast.js';
import type { MessageNodeHandlers } from './message-node.js';

type ChatTurns = ReturnType<typeof createChatTurns>;
type QuotaStore = ReturnType<typeof createQuotaStore>;
type Persistence = ReturnType<typeof createPersistence>;
type WorktreePill = ReturnType<typeof createWorktreePill>;
type TurnDock = ReturnType<typeof createTurnDock>;
type TaskQueue = ReturnType<typeof createTaskQueue>;
/** Optional settle details the queue accepts (queue id and skip flag). */
type QueueSettleInfo = Parameters<TaskQueue['onSettled']>[2];
type WorktreePillPopover = Parameters<typeof createWorktreePill>[0]['popover'];

/** Options the toaster accepts; `tone` matches the toaster's own tone list. */
export interface ToastOptions {
  tone?: ToastTone;
  actionLabel?: string;
  onAction?: (() => void) | null;
  ms?: number;
  turnRequest?: boolean;
}
export type ToastFn = (message: string, options?: ToastOptions) => void;

/**
 * Optional bridge-only methods for notification access. The Platform type does not declare them,
 * so they are added here; the host may leave them out.
 */
type NotifyApp = Platform['app'] & {
  notifyChat?: (text: string, conversationId: string) => Promise<boolean>;
  notificationAccessState?: () => Promise<unknown>;
  requestNotificationAccess?: () => Promise<unknown>;
};

export interface TaskFeaturesDeps {
  store: Store;
  getTurns: () => ChatTurns;
  persistence: Persistence;
  quota: QuotaStore;
  getPlatform: () => HostPlatform | null;
  onWorkdirChange?: (conv: Conversation) => void;
  onChooseFolder?: (conv: Conversation, currentCwd: string) => void;
  onSelectConversation?: (id: string) => void;
  compactChat?: (conv: Conversation) => Promise<boolean | null>;
}

/** Message text for a thrown value, or '' when there is none. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message;
  return '';
}

/** A host session the queue still tracks: running, or exited but not yet released. */
function isLiveSession(value: unknown): value is { id: string } {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('state' in value)) return false;
  return typeof value.id === 'string' && (value.state === 'running' || value.state === 'exited');
}

export function createTaskFeatures({ store, getTurns, persistence, quota, getPlatform, onWorkdirChange, onChooseFolder, onSelectConversation, compactChat }: TaskFeaturesDeps) {
  let toast: ToastFn = () => {};
  let notificationOffered = false;
  const turnsProxy: TaskTurns = {
    send: (...args) => getTurns().send(...args),
    stop: conv => getTurns().stop(conv),
    adopt: (...args) => getTurns().adopt(...args),
    input: (...args) => getTurns().input(...args),
    canInput: (...args) => getTurns().canInput(...args),
    folderOwner: (...args) => getTurns().folderOwner(...args),
  };

  /**
   * Whether the StasiunAI window is currently visible and focused. A visible document can still
   * belong to an unfocused window, so the document must also report focus when supported.
   */
  function isAppActive(): boolean {
    if (typeof document === 'undefined') return true;
    const visibility = document.visibilityState;
    if (visibility === 'hidden' || (visibility && visibility !== 'visible')) return false;
    if (typeof document.hasFocus === 'function') {
      try { return document.hasFocus() === true; } catch { return false; }
    }
    return true;
  }

  /** Whether the user is looking at this exact chat right now. */
  function isChatSeen(conv: Conversation): boolean {
    return conv.id === store.state.activeConversationId && isAppActive();
  }

  function openChatAction(convId: string): Pick<ToastOptions, 'actionLabel' | 'onAction'> {
    return onSelectConversation
      ? { actionLabel: 'Buka chat', onAction: () => onSelectConversation(convId) }
      : {};
  }

  /**
   * Route a settled turn to at most one surface: in-chat only when viewing it, in-app toast or
   * sidebar mark when using another chat, and an OS notification only when the app is inactive.
   */
  function notifyDone(conv: Conversation, message: ChatMessage): void {
    if (conv.deleting) return;
    const prompt = activeTurnPrompt(conv);
    const turnRequest = prompt?.message === message && (
      prompt.kind === 'question' || prompt.kind === 'mcp' ||
      (prompt.kind === 'network' && message.networkIssue?.canRetry) ||
      (prompt.kind === 'blocked' && message.blocked?.actions?.some(action =>
        action === 'change-permission' || action === 'manage-desktop'))
    );
    const needsInput = Boolean(turnRequest || message.question?.status === 'pending');
    const isBlocked = message.blocked?.state === 'blocked';
    if (message.status === 'stopped' && !needsInput && !isBlocked) return;

    const appActive = isAppActive();
    const seen = conv.id === store.state.activeConversationId && appActive;
    const isDone = !needsInput && !isBlocked && message.status === 'done';

    if (isDone) {
      if (seen) return;
      conv.unreadDone = true;
      store.notify();
      if (appActive) return;
      const agent = getAgentLabel(message.agent ?? conv.activeAgent);
      notify(conv.id, `${agent} selesai: ${conv.title}`);
      return;
    }

    if (seen) return;
    const agent = getAgentLabel(message.agent ?? conv.activeAgent);
    const outcome = message.question?.status === 'pending' ? 'butuh jawaban'
      : turnRequest ? 'butuh izin'
        : isBlocked ? 'terblokir oleh izin'
          : 'gagal';
    const text = `${agent} ${outcome}: ${conv.title}`;
    const options: ToastOptions = needsInput
      ? { turnRequest: true }
      : { tone: isBlocked ? 'warning' : 'error' };
    if (appActive) toast(text, { ...options, ...openChatAction(conv.id) });
    else notify(conv.id, text, options);
  }

  function notify(conversationId: string, text: string, options: ToastOptions = {}): void {
    const platform = getPlatform();
    const hasOptions = Object.keys(options).length > 0;
    void (async () => {
      const app = platform?.app as NotifyApp | undefined;
      let shown = false;
      try {
        // A host may answer with a boolean; a plain void result means the notice was not shown here.
        const result: unknown = app?.notifyChat ? await app.notifyChat(text, conversationId) : await app?.notify?.(text);
        shown = result === true;
      } catch { /* Use the in-app fallback. */ }
      if (shown) return;
      let access: unknown = 'unavailable';
      try { access = await app?.notificationAccessState?.() ?? 'unavailable'; } catch { /* Use a plain toast. */ }
      if (!notificationOffered && access === 'prompt' && app?.requestNotificationAccess) {
        // Keep the narrowed host object: calling through it preserves `this` for the bridge method.
        const bridge = app;
        notificationOffered = true;
        toast(`${text}. Izinkan notifikasi agar kabar tugas tampil saat aplikasi di latar belakang.`, {
          ...options, actionLabel: 'Izinkan', onAction: () => { void bridge.requestNotificationAccess?.(); },
        });
      } else {
        const fallback = { ...options, ...openChatAction(conversationId) };
        toast(text, hasOptions || Object.keys(fallback).length > 0 ? fallback : undefined);
      }
    })();
  }

  /** Continue a blocked Plan turn in Tanya, for this turn only; the chat keeps its own permission. */
  async function continueInAsk(conv: Conversation, message: ChatMessage): Promise<void> {
    const previousBlocked = message.blocked;
    if (previousBlocked) message.blocked = { ...previousBlocked, state: 'resolved' };
    const accepted = await queue.retry(conv, message, { permission: 'ask' }).catch(() => false);
    if (accepted) {
      if (isChatSeen(conv)) toast(t('mode_switch.auto_ask'));
      return;
    }
    // The manual card and its usual notice take over.
    message.blocked = previousBlocked;
    store.notify();
    notifyDone(conv, message);
  }

  const queue = createTaskQueue({
    store, turns: turnsProxy,
    getRepo: () => persistence.getRepo(), getChats: () => persistence.getChatsService(),
    quotaState: (agent, model) => quota.status(agent, model ?? '').state,
    ensureLoaded: conv => persistence.ensureLoaded(conv),
    // Turns the host still owns after a reload (bridge sessions); the desktop host has none.
    liveTurns: async () => {
      const sessions: unknown = await getPlatform()?.sessions?.list?.();
      return Array.isArray(sessions) ? sessions.filter(isLiveSession).map(session => session.id) : [];
    },
    releaseTurn: id => Promise.resolve(getPlatform()?.sessions?.kill?.(id, 'SIGKILL')),
    notifyDone,
    autoRecover: (conv, message) => canAutoAsk(message, store.state.platformMode) ? continueInAsk(conv, message) : null,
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
    hasQueuedWork: conv => queue.isRecovering(conv.id) || queue.queued(conv.id).length > 0,
    queue,
    onWorkdirChange: conv => {
      onWorkdirChange?.(conv);
      void queue.pump();
    },
  });

  /**
   * CLI sessions the Resume pill can show: only the chat's folder (`~` when none), and never a session
   * that is already attached to a chat.
   */
  async function listCliSessions(agent: string, cwd: string): Promise<CliSessionItem[]> {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    const attached = new Set<string>(await persistence.getRepo()?.listAgentSessionIds(agent) ?? []);
    const options = { cwd, exclude: attached };
    if (agent === 'claude') return scanClaudeSessions(platform, options);
    if (agent === 'codex') return scanCodexSessions(platform, options);
    if (agent === 'agy') return scanAgySessions(platform, options);
    return [];
  }

  /** Read a listed session and attach it to an empty chat. */
  async function importSessionInto(conv: Conversation, item: CliSessionItem): Promise<boolean> {
    const platform = getPlatform();
    if (!platform) return false;
    const detail = await readSessionForImport(platform, item);
    return persistence.importCliSession(conv, { item, cwd: detail.cwd || item.cwd, messages: detail.messages });
  }

  /** Stop the running turn of any chat (sidebar row menu). */
  function stopConversation(id: string): void {
    const conv = store.state.conversations.find(item => item.id === id);
    if (conv) getTurns().stop(conv);
  }

  /** Worktree offer dismissed per chat for the current queued head, so "Tunggu" stays until a new message. */
  const waitWorktree = new Map<string, string>();
  function queuedHeadKey(conv: Conversation, cwd: string | undefined): string {
    const head = queue.queued(conv.id)[0];
    return head && head.kind === 'message' && (head.context.cwd || '~') === (cwd || '~') ? `${head.id}:${cwd}` : '';
  }
  function shouldOfferWorktree(conv: Conversation): boolean {
    if (conv.worktree || conv.messages.length || queue.holdReason(conv) !== 'folder') return false;
    const cwd = conv.cwd || '~';
    const key = queuedHeadKey(conv, cwd);
    if (!key || waitWorktree.get(conv.id) === key) return false;
    return worktrees.canStartInWorktree(conv);
  }
  function announceWorktree(result: { path: string, dirty: boolean, carried?: boolean }, message: string): void {
    const note = result.dirty && !result.carried ? ' Perubahan yang belum di-commit tetap di folder asal.'
      : result.carried ? ' Perubahan lokal yang belum di-commit ikut dibawa ke worktree.' : '';
    toast(`${message}${note}`, { tone: 'success' });
  }
  async function startWorktreeFromQueue(id: string): Promise<void> {
    const conv = store.state.conversations.find(item => item.id === id);
    if (!conv) return;
    try {
      const result = await worktrees.startInNewWorktree(conv);
      announceWorktree(result, 'Chat sekarang bekerja di worktree baru.');
    } catch (error) {
      toast(`Gagal membuat worktree. ${errorMessage(error)}`.trim(), { tone: 'error' });
    }
  }

  const queueStrip = createQueueStrip({
    onCancel: (id: string) => void queue.cancel(id),
    onSendNow: (id: string) => void queue.sendNow(id).catch(() => toast('Gagal mengirim pesan sekarang.', { tone: 'error' })),
    onResume: (id: string) => queue.resume(id),
    onRetryQuota: (id: string) => queue.retryQuota(id),
    shouldOfferWorktree,
    onWorktree: (id: string) => void startWorktreeFromQueue(id),
    onWait: (id: string) => {
      const conv = store.state.conversations.find(item => item.id === id);
      const key = conv ? queuedHeadKey(conv, conv.cwd || '~') : '';
      if (key) waitWorktree.set(id, key);
      store.notify();
    },
  });
  let worktreePill: WorktreePill | null = null;
  let resumePill: ResumePill | null = null;
  let turnDock: TurnDock | null = null;

  function findMessage(messageId: string): { conv: Conversation, message: ChatMessage | undefined } {
    const conv = store.getActiveConversation();
    return { conv, message: conv.messages.find(item => item.id === messageId) };
  }

  /**
   * Composer send: create the chosen worktree first, then queue the message for this chat.
   * A project with "auto" policy starts a draft chat in a new worktree when its folder is busy.
   */
  async function submit(conv: Conversation, input: SubmitInput): Promise<boolean> {
    const project = conv.projectId
      ? store.state.projects.find(item => item.id === conv.projectId) ?? null
      : null;
    if (project && (project.folders?.length ?? 0) > 0) {
      const scope = resolveFolderScope(
        { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
        project.folders!,
        conv.selectedFolderIds,
      );
      if (!scope.valid) {
        toast(scope.error || 'Cakupan folder sudah berubah. Pilih ulang folder proyek.', { tone: 'warning' });
        return false;
      }
    }
    const support = evaluateScopeSupport({
      agent: conv.activeAgent,
      permission: conv.activePermission,
      additionalDirs: conv.additionalDirs,
    });
    if (!support.supported) {
      toast(support.reason || 'Kombinasi agen, izin, dan multi-folder ini tidak didukung.', { tone: 'warning' });
      return false;
    }
    // The commit the chat starts from is taken before any worktree is made, and kept with the chat.
    if (!conv.messages.length && !conv.chatBaseHead) {
      const start = await worktrees.startCommit(conv);
      if (start) {
        conv.chatBaseHead = start.head;
        await persistence.setChatBaseHead?.(conv);
      }
    }
    try {
      const prepared = await worktrees.prepare(conv);
      if (prepared) announceWorktree(prepared, 'Chat sekarang bekerja di worktree baru.');
    } catch (error) {
      toast(errorMessage(error) || 'Gagal menyiapkan worktree sebelum menjalankan agen.', { tone: 'error' });
      return false;
    }
    await worktrees.check(conv);
    const policy = project?.worktreePolicy ?? 'ask';
    if (policy === 'auto' && !conv.worktree && !conv.messages.length && (conv.additionalDirs?.length ?? 0) <= (project?.internalPath ? 1 : 0) && queue.folderConflict(conv)) {
      const base = conv.gitBase ?? await worktrees.inspect(conv).catch(() => null);
      if (base) {
        try {
          const result = await worktrees.startInNewWorktree(conv);
          announceWorktree(result, 'Chat berjalan di worktree baru karena folder sedang dipakai chat lain.');
        } catch (error) {
          toast(`Worktree otomatis gagal dibuat. ${errorMessage(error)}`.trim(), { tone: 'error' });
        }
      }
    }
    try {
      await persistence.ensureConversationFoldersPersisted?.(conv);
    } catch (error) {
      toast(errorMessage(error) || 'Gagal menyimpan cakupan folder chat.', { tone: 'error' });
      return false;
    }
    return queue.submit(conv, input);
  }

  // Shared by the messages view and the turn dock, so each handler is typed against both.
  const messageHandlers: MessageNodeHandlers & TurnDockHandlers = {
    onRetry(messageId: string) {
      const { conv, message } = findMessage(messageId);
      if (message) {
        void queue.retry(conv, message, { permission: conv.activePermission })
          .catch(() => toast('Gagal mengantrekan percobaan ulang.', { tone: 'error' }));
      }
    },
    onRecoverSession(messageId: string) {
      const { conv, message } = findMessage(messageId);
      if (!message) return;
      void queue.recoverSession(conv, message)
        .then(started => { if (!started) toast('Sesi baru belum bisa dimulai sekarang. Coba lagi setelah giliran selesai.'); })
        .catch(() => toast('Gagal memulai sesi baru.', { tone: 'error' }));
    },
    onChooseFolder(messageId: string) {
      const { conv, message } = findMessage(messageId);
      if (!conv || conv.worktreeMissing) return;
      onChooseFolder?.(conv, message?.retryContext?.cwd || conv.cwd || '~');
    },
    onKeepWaiting(messageId: string) {
      const { conv } = findMessage(messageId);
      if (conv) getTurns().keepWaiting(conv);
    },
    onStopStalled(messageId: string) {
      const { conv } = findMessage(messageId);
      if (conv) getTurns().stop(conv);
    },
    async onAnswerQuestion(messageId: string, answer: string): Promise<boolean> {
      const { conv, message } = findMessage(messageId);
      if (!message) return false;
      const accepted = await queue.answer(conv, message, answer);
      store.notify();
      return accepted;
    },
    onAnswerApproval(messageId: string, approvalId: string, allow: boolean): boolean {
      const { conv, message } = findMessage(messageId);
      if (!message || !conv) return false;
      const accepted = getTurns().answerApproval(conv, approvalId, allow);
      store.notify();
      return accepted;
    },
    onAllowSimilar(messageId: string, approvalId: string): boolean {
      const { conv, message } = findMessage(messageId);
      if (!message || !conv) return false;
      const accepted = getTurns().answerApproval(conv, approvalId, true, 'chat');
      store.notify();
      return accepted;
    },
    onDismissQuestion(messageId: string): void {
      const { conv, message } = findMessage(messageId);
      if (message) {
        void queue.dismissQuestion(conv, message)
          .catch(error => toast(errorMessage(error) || 'Pertanyaan belum bisa dilewati. Coba lagi.', { tone: 'error' }))
          .finally(() => store.notify());
      }
    },
    async onDenyNetwork(messageId: string): Promise<boolean> {
      const { conv, message } = findMessage(messageId);
      if (!message?.networkIssue || conv.running) return false;
      await persistence.getRepo()?.dismissNetworkIssue(message.storedId ?? messageId);
      delete message.networkIssue;
      store.notify();
      return true;
    },
    async onDenyMcp(messageId: string): Promise<boolean> {
      const { conv, message } = findMessage(messageId);
      if (!message?.mcpIssue || conv.running) return false;
      await persistence.getRepo()?.dismissMcpIssue(message.storedId ?? messageId);
      delete message.mcpIssue;
      store.notify();
      return true;
    },
    async onRecoverMcp(messageId: string, scope: 'turn' | 'chat' = 'turn'): Promise<boolean> {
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
          // The offer is used up: neither the dock nor the answer should propose it again.
          message.mcpIssue = { ...message.mcpIssue, canRetry: false };
          store.notify();
        }
        return accepted;
      } catch {
        toast('Gagal mengantrekan lanjutan dengan MCP.', { tone: 'error' });
        return false;
      }
    },
    async onRecoverNetwork(messageId: string, scope: 'turn' | 'chat' = 'turn'): Promise<boolean> {
      const { conv, message } = findMessage(messageId);
      if (!message?.networkIssue?.canRetry || message.status === 'superseded' || conv.running) return false;
      const context = message.retryContext;
      const protectWrites = isFreeChat(conv) || Boolean(conv.worktree && normalizeWorkFolder(context?.cwd) === normalizeWorkFolder(conv.worktree.path));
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
        toast('Gagal mengantrekan lanjutan dengan jaringan.', { tone: 'error' });
        return false;
      }
    },
    async onRunInBackground(messageId: string): Promise<void> {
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
     * "turn" retries with the new permission only; "chat" keeps it for the chat.
     * `compact` compacts the session first, so the retry does not rewrite its whole cache.
     */
    async onRecoverPermission(messageId: string, action: string, scope: 'turn' | 'chat' = 'turn', { compact = false }: { compact?: boolean } = {}): Promise<string | void> {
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
            toast(`Izin ${forChat ? 'chat ini' : 'giliran ini'} diubah ke ${label} dan giliran dilanjutkan.`);
          } else {
            toast('Giliran belum bisa dilanjutkan. Coba lagi.', { tone: 'error' });
            message.blocked = previousBlocked;
            store.notify();
          }
        } catch {
          message.blocked = previousBlocked;
          store.notify();
          toast('Gagal melanjutkan giliran.', { tone: 'error' });
        }
        return;
      }
      const platform = getPlatform();
      if (!platform) return;
      const actions: readonly string[] = message.blocked?.actions ?? [];
      if (action !== 'manage-desktop' || !actions.includes(action)) return;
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

  /** Settle the finished turn, pump the queue, and clean up its worktree when it is safe. */
  function onTurnSettled(conv: Conversation, message: ChatMessage | null, info?: QueueSettleInfo): void {
    queue.onSettled(conv, message, info);
    void worktrees.cleanupAfterTurn(conv);
  }

  return {
    queue, worktrees, queueStrip, messageHandlers, submit, stopConversation, onTurnSettled,
    /**
     * Track a settled background subtask. Its steps already update the Work Block and storage;
     * the main turn result owns user notifications, so no separate desktop/toast notice is sent.
     */
    notifyBackgroundSettled(conv: Conversation, _step: { title: string, state: string, backgroundInterrupted?: boolean }): void {
      if (conv.deleting) return;
      // A background subtask may have kept the worktree busy when the turn settled or the chat was archived.
      void worktrees.cleanupAfterTurn(conv);
    },
    /** A permission request waits for the user until answered. */
    notifyApproval(conv: Conversation, request: { tool: string }): void {
      if (conv.deleting) return;
      if (isChatSeen(conv)) return;
      const text = `${getAgentLabel(conv.activeAgent)} butuh izin (${request.tool}): ${conv.title}`;
      if (isAppActive()) toast(text, { turnRequest: true, ...openChatAction(conv.id) });
      else notify(conv.id, text, { turnRequest: true });
    },
    /** Clear the unseen-done mark once the user returns to the active chat. */
    clearActiveUnread(): void {
      const conv = store.getActiveConversation();
      if (!conv?.unreadDone || !isAppActive()) return;
      conv.unreadDone = false;
      store.notify();
    },
    /** Put the worktree pill next to the composer's folder pill. */
    mountWorktreePill({ slot, popover, host }: { slot: HTMLElement, popover: WorktreePillPopover, host: HTMLElement }): WorktreePill {
      worktreePill = createWorktreePill({
        worktrees, popover, dialog: createWorktreeDialog(host),
        getProject: conv => conv.projectId ? store.state.projects.find(p => p.id === conv.projectId) ?? null : null,
        toast: (message, options) => toast(message, options),
      });
      slot.append(worktreePill.el);
      return worktreePill;
    },
    /** Put the Resume pill next to the folder and worktree pills on the chat start screen. */
    mountResumePill({ slot }: { slot: HTMLElement }): ResumePill {
      resumePill = createResumePill({
        listSessions: listCliSessions,
        importSession: importSessionInto,
        toast: (message, options) => toast(message, options),
      });
      slot.append(resumePill.el);
      return resumePill;
    },
    mountTurnDock(slot: HTMLElement, pillSlot: HTMLElement): TurnDock {
      turnDock = createTurnDock(messageHandlers);
      slot.append(turnDock.el);
      pillSlot.append(turnDock.networkPill);
      return turnDock;
    },
    setToast(fn: ToastFn): void { toast = fn; },
    /** Render queue-related views for the active conversation. */
    render(conv: Conversation): void {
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
    async onStorageReady(repo: Parameters<QuotaStore['attachRepo']>[0]): Promise<void> {
      await quota.attachRepo(repo);
      // Mark missing worktrees before restoring and pumping the queue.
      await Promise.all(store.state.conversations.filter(conv => conv.worktree).map(conv => worktrees.check(conv)));
      await queue.restore();
    },
    async onConversationLoaded(conv: Conversation): Promise<void> {
      await queue.decorate(conv);
      await worktrees.check(conv);
    },
  };
}
