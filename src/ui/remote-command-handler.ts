// Runs commands sent by a paired phone on this Mac, without changing which chat is open here.
import { ArtifactTooLargeError } from '../core/artifact-reader.js';
import { REMOTE_FILE_ID } from '../core/remote/files.js';
import type { HostCommand } from '../core/remote/host-manager.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';
import { INITIAL_SNAPSHOT_MESSAGES, MAX_SNAPSHOT_MESSAGES } from '../core/remote/conversation-snapshot.js';
import type { RemoteModelChoice } from './remote-model-choice.js';
import { toQueueAction, type RemoteQueueAction } from './remote-queue.js';
import { toPermission } from './remote-browser-draft.js';
import { readRemoteAttachments, REMOTE_ATTACHMENT_ERROR } from './remote-attachments.js';
import type { PendingAttachment } from './attachments.js';
import type { ChatMessage, Conversation, PermissionPreset } from './state.js';

export interface RemoteCommandResult {
  ok: boolean;
  message?: string;
}

export interface RemoteCommandHandlerOptions {
  getConversations: () => Conversation[];
  getActiveConversation: () => Conversation | null | undefined;
  /** False while storage, folder access or the platform is not ready to run a turn. */
  isReady: () => boolean;
  ensureLoaded: (conv: Conversation) => Promise<void>;
  /** Send the chat to connected phones. `force` resends it even when nothing changed. */
  publish: (conv: Conversation, options?: { force?: boolean }) => void;
  openArtifact?: (device: string, id: string, conv: Conversation, message: ChatMessage, path: string) => Promise<boolean>;
  browserSnapshot?: (device: string, id: string, conv: Conversation) => Promise<{ title: string; takenAt: number } | null>;
  takeUpload?: (device: string, id: string) => Promise<ArrayBuffer | null>;
  now?: () => number;
  submit: (conv: Conversation, text: string, attachments?: PendingAttachment[], clientKey?: string) => Promise<boolean>;
  retry: (conv: Conversation, message: ChatMessage, onNeedsConfirmation: () => void) => Promise<boolean>;
  /** True for a project registered on this Mac that is not archived. */
  hasProject: (id: string) => boolean;
  /** True when a new chat of this project can get its own worktree. */
  canUseWorktree: (projectId: string) => Promise<boolean>;
  /** True when the project has several folders, which phones cannot choose between yet. */
  hasMultipleFolders?: (projectId: string) => boolean;
  createChat: (projectId: string | null, id: string) => Promise<Conversation>;
  discardChat: (conv: Conversation) => void;
  /** Null when this Mac does not offer the requested agent, model or effort. */
  parseModel: (payload: Record<string, unknown>) => RemoteModelChoice | null;
  setModel: (conv: Conversation, choice: RemoteModelChoice) => void;
  /** `null` hands the chat back to the project or global default. */
  setPermission: (conv: Conversation, permission: PermissionPreset | null) => Promise<void>;
  manageChats: {
    rename: (id: string, title: string) => Promise<void> | undefined;
    pin: (id: string, pinned: boolean) => Promise<void> | undefined;
    archive: (id: string) => Promise<void> | undefined;
  };
  /** Starts reading; the result reaches phones with the next workspace update. */
  refreshQuota: () => void;
  runQueueAction: (conv: Conversation, action: RemoteQueueAction, itemId: string) => Promise<RemoteCommandResult>;
  stop: (conv: Conversation) => void;
  answerApproval: (conv: Conversation, approvalId: string, allow: boolean) => boolean;
  answerQuestion: (conv: Conversation, message: ChatMessage, answer: string) => Promise<boolean>;
  dismissQuestion: (conv: Conversation, message: ChatMessage) => Promise<boolean>;
  updateHostName: (hostName: string) => Promise<unknown>;
  onApprovalAnswered?: (allow: boolean) => void;
}

const MAX_PROMPT_CHARS = 20_000;
// Chats a phone opened recently keep receiving updates even while idle on this Mac.
const MAX_WATCHED = 6;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INVALID_MODEL: RemoteCommandResult = { ok: false, message: 'Model tidak tersedia di Mac.' };
const INVALID_PERMISSION: RemoteCommandResult = { ok: false, message: 'Izin tidak dikenal.' };
const INVALID_ATTACHMENTS: RemoteCommandResult = { ok: false, message: REMOTE_ATTACHMENT_ERROR };
const NOT_FOUND: RemoteCommandResult = { ok: false, message: 'Percakapan tidak ditemukan di Mac.' };

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

const BROWSER_SNAPSHOT_COOLDOWN_MS = 2_000;
const NO_BROWSER_PAGE: RemoteCommandResult = { ok: false, message: 'Belum ada halaman yang dibuka di chat ini.' };

export function createRemoteCommandHandler(options: RemoteCommandHandlerOptions) {
  const watched = new Set<string>();
  // How many recent messages each opened chat sends to the phone.
  const limits = new Map<string, number>();
  const creating = new Set<string>();
  const openingArtifact = new Set<string>();
  const takingBrowserSnapshot = new Set<string>();
  const lastBrowserSnapshotAt = new Map<string, number>();
  const submittingFiles = new Set<string>();
  const now = options.now ?? Date.now;

  function watch(id: string): void {
    watched.delete(id);
    watched.add(id);
    while (watched.size > MAX_WATCHED) {
      const oldest = watched.values().next().value as string;
      watched.delete(oldest);
      limits.delete(oldest);
    }
  }

  /** An unknown ID must never fall back to the chat open on this Mac: the message would land in the wrong chat. */
  function resolve(command: HostCommand): Conversation | null {
    const id = text(command.payload.conversationId);
    const conv = id
      ? options.getConversations().find(item => item.id === id)
      : options.getActiveConversation();
    return conv && !conv.archived && !conv.deleting ? conv : null;
  }

  async function open(command: HostCommand): Promise<RemoteCommandResult> {
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    watch(conv.id);
    const limit = command.payload.limit;
    if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) {
      limits.set(conv.id, Math.min(limit, MAX_SNAPSHOT_MESSAGES));
    }
    await options.ensureLoaded(conv);
    options.publish(conv, { force: true });
    return conv.loaded
      ? { ok: true, message: 'Riwayat dikirim.' }
      : { ok: false, message: conv.loadError || 'Gagal membuka riwayat di Mac.' };
  }

  async function openArtifact(device: string, command: HostCommand): Promise<RemoteCommandResult> {
    if (!options.openArtifact) return { ok: false, message: 'Buka file ini di Mac.' };
    const path = command.payload.path;
    const id = text(command.payload.transferId);
    const messageId = text(command.payload.messageId);
    if (!text(command.payload.conversationId) || !messageId || typeof path !== 'string' || !path || !REMOTE_FILE_ID.test(id)) {
      return { ok: false, message: 'Permintaan artefak tidak valid.' };
    }
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    if (openingArtifact.has(device) || openingArtifact.size >= 2) {
      return { ok: false, message: 'Pratinjau lain sedang disiapkan. Coba lagi.' };
    }
    openingArtifact.add(device);
    try {
      await options.ensureLoaded(conv);
      const message = conv.loaded && conv.messages.find(item => item.id === messageId);
      if (!message || resolve(command) !== conv) return { ok: false, message: 'Pesan artefak tidak ditemukan.' };
      return await options.openArtifact(device, id, conv, message, path)
        ? { ok: true } : { ok: false, message: 'Buka file ini di Mac.' };
    } catch (error) {
      return { ok: false, message: error instanceof ArtifactTooLargeError
        ? 'Ukuran artefak melebihi batas 10 MB.' : 'Artefak tidak dapat dibuka dari Remote.' };
    } finally {
      openingArtifact.delete(device);
    }
  }

  async function browserSnapshot(device: string, command: HostCommand): Promise<RemoteCommandResult> {
    if (!options.browserSnapshot) return NO_BROWSER_PAGE;
    const id = text(command.payload.transferId);
    if (!text(command.payload.conversationId) || !REMOTE_FILE_ID.test(id)) {
      return { ok: false, message: 'Permintaan tampilan Browser tidak valid.' };
    }
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    const current = now();
    const last = lastBrowserSnapshotAt.get(device);
    if (last !== undefined && current - last < BROWSER_SNAPSHOT_COOLDOWN_MS) {
      return { ok: false, message: 'Tunggu 2 detik sebelum memperbarui lagi.' };
    }
    if (takingBrowserSnapshot.has(device) || takingBrowserSnapshot.size >= 2) {
      return { ok: false, message: 'Tampilan Browser lain sedang disiapkan. Coba lagi.' };
    }
    lastBrowserSnapshotAt.set(device, current);
    takingBrowserSnapshot.add(device);
    try {
      const result = await options.browserSnapshot(device, id, conv);
      if (!result) return NO_BROWSER_PAGE;
      return { ok: true, message: JSON.stringify({ title: result.title.slice(0, 200), takenAt: result.takenAt }) };
    } catch {
      return NO_BROWSER_PAGE;
    } finally {
      takingBrowserSnapshot.delete(device);
    }
  }

  async function answerQuestion(conv: Conversation, command: HostCommand, messageId: string): Promise<RemoteCommandResult> {
    const message = conv.messages.find(item => item.id === messageId && item.question?.status === 'pending');
    if (!message) return { ok: false, message: 'Pertanyaan sudah dijawab atau tidak ditemukan.' };
    const accepted = command.payload.dismiss === true
      ? await options.dismissQuestion(conv, message)
      : await options.answerQuestion(conv, message, text(command.payload.text));
    options.publish(conv, { force: true });
    return accepted ? { ok: true } : { ok: false, message: 'Jawaban belum bisa dikirim.' };
  }

  async function attachmentsFor(device: string, payload: HostCommand['payload']) {
    const take = options.takeUpload;
    const request = payload.attachmentRequest;
    if (!take || typeof request !== 'string' || !REMOTE_FILE_ID.test(request)) return null;
    const attachments = await readRemoteAttachments(payload.attachmentIds, id => take(device, id));
    return attachments && { attachments, clientKey: `remote:${device}:${text(payload.conversationId)}:${request}` };
  }

  async function send(command: HostCommand, device: string): Promise<RemoteCommandResult> {
    const prompt = text(command.payload.text);
    const questionMessageId = text(command.payload.questionMessageId);
    const dismissing = Boolean(questionMessageId) && command.payload.dismiss === true;
    const hasFiles = command.payload.attachmentIds !== undefined;
    if (hasFiles && (questionMessageId || !text(command.payload.conversationId))) return INVALID_ATTACHMENTS;
    if ((!prompt && !dismissing && !hasFiles) || prompt.length > MAX_PROMPT_CHARS) return { ok: false, message: 'Pesan tidak valid.' };
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    if (creating.has(conv.id)) return { ok: false, message: 'Chat ini masih disiapkan di Mac. Tunggu sebentar.' };
    watch(conv.id);
    await options.ensureLoaded(conv);
    if (!conv.loaded) return { ok: false, message: conv.loadError || 'Riwayat percakapan belum bisa dibuka di Mac.' };
    if (questionMessageId) return answerQuestion(conv, command, questionMessageId);
    let accepted: boolean;
    if (hasFiles) {
      const files = await attachmentsFor(device, command.payload);
      if (!files) return INVALID_ATTACHMENTS;
      accepted = await options.submit(conv, prompt, files.attachments, files.clientKey).catch(() => false);
    } else {
      accepted = await options.submit(conv, prompt);
    }
    options.publish(conv, { force: true });
    return accepted
      ? { ok: true, message: 'Pesan dikirim ke agen.' }
      : { ok: false, message: 'Pesan belum bisa dikirim. Coba lagi.' };
  }

  /** Remove a chat whose first message was not accepted, so no empty chat stays behind. */
  function abandon(id: string, conv: Conversation | null): RemoteCommandResult {
    if (conv) options.discardChat(conv);
    // A chat that was already stored stays, so the phone can send its message again there.
    if (conv && options.getConversations().includes(conv)) {
      options.publish(conv, { force: true });
      return {
        ok: false,
        message: conv.workdirMode === 'worktree' && !conv.worktree
          ? 'Worktree belum bisa dibuat di Mac. Coba kirim lagi.' : 'Chat baru belum bisa dimulai. Coba lagi.',
      };
    }
    watched.delete(id);
    return { ok: false, message: 'Chat baru belum bisa dimulai. Coba lagi.' };
  }

  async function newChat(command: HostCommand, device: string): Promise<RemoteCommandResult> {
    const { payload } = command;
    const prompt = text(payload.text);
    const hasFiles = payload.attachmentIds !== undefined;
    if ((!prompt && !hasFiles) || prompt.length > MAX_PROMPT_CHARS) return { ok: false, message: 'Pesan tidak valid.' };
    const id = text(payload.conversationId);
    if (!UUID.test(id)) return { ok: false, message: 'ID percakapan tidak valid.' };
    if (creating.has(id) || options.getConversations().some(conv => conv.id === id)) {
      return { ok: false, message: 'Percakapan ini sudah ada di Mac.' };
    }
    const projectId = text(payload.projectId) || null;
    if (projectId && !options.hasProject(projectId)) return { ok: false, message: 'Proyek tidak terdaftar di Mac.' };
    // Without a choice the chat keeps the defaults of its project or this Mac.
    const choice = payload.agent === undefined ? null : options.parseModel(payload);
    if (payload.agent !== undefined && !choice) return INVALID_MODEL;
    const permission = toPermission(payload.permission);
    if (payload.permission !== undefined && !permission) return INVALID_PERMISSION;
    const useWorktree = payload.worktree === true;
    creating.add(id);
    let conv: Conversation | null = null;
    try {
      if (useWorktree && projectId && options.hasMultipleFolders?.(projectId)) {
        return { ok: false, message: 'Worktree untuk proyek multi-folder belum didukung dari remote. Mulai chat ini di Mac.' };
      }
      if (useWorktree && !(projectId && await options.canUseWorktree(projectId))) {
        return { ok: false, message: 'Worktree hanya tersedia untuk proyek Git.' };
      }
      const files = hasFiles ? await attachmentsFor(device, payload) : null;
      if (hasFiles && !files) return INVALID_ATTACHMENTS;
      conv = await options.createChat(projectId, id);
      if (choice) options.setModel(conv, choice);
      if (permission) await options.setPermission(conv, permission);
      if (useWorktree) conv.workdirMode = 'worktree';
      watch(id);
      const accepted = files
        ? await options.submit(conv, prompt, files.attachments, files.clientKey)
        : await options.submit(conv, prompt);
      if (!accepted) return abandon(id, conv);
      options.publish(conv, { force: true });
      return { ok: true, message: 'Chat baru dimulai.' };
    } catch {
      return abandon(id, conv);
    } finally {
      creating.delete(id);
    }
  }

  async function setModel(command: HostCommand): Promise<RemoteCommandResult> {
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    const choice = options.parseModel(command.payload);
    if (!choice) return INVALID_MODEL;
    await options.ensureLoaded(conv);
    if (!conv.loaded) return { ok: false, message: conv.loadError || 'Riwayat percakapan belum bisa dibuka di Mac.' };
    options.setModel(conv, choice);
    options.publish(conv, { force: true });
    return { ok: true, message: 'Model diganti.' };
  }

  async function setPermission(command: HostCommand): Promise<RemoteCommandResult> {
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    // Only an explicit null means "follow the settings"; anything unknown must not change the access.
    const permission = command.payload.permission === null ? null : toPermission(command.payload.permission);
    if (permission === undefined) return INVALID_PERMISSION;
    await options.ensureLoaded(conv);
    if (!conv.loaded) return { ok: false, message: conv.loadError || 'Riwayat percakapan belum bisa dibuka di Mac.' };
    await options.setPermission(conv, permission);
    options.publish(conv, { force: true });
    return { ok: true, message: 'Izin diganti.' };
  }

  async function retryMessage(command: HostCommand): Promise<RemoteCommandResult> {
    if (!text(command.payload.conversationId)) return NOT_FOUND;
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    const messageId = text(command.payload.messageId);
    if (!messageId) return { ok: false, message: 'ID pesan wajib diisi.' };
    watch(conv.id);
    await options.ensureLoaded(conv);
    if (resolve(command) !== conv) return NOT_FOUND;
    if (!conv.loaded) return { ok: false, message: conv.loadError || 'Riwayat percakapan belum bisa dibuka di Mac.' };
    const message = conv.messages.find(item => item.id === messageId && item.role === 'assistant');
    if (!message) return { ok: false, message: 'Pesan tidak ditemukan.' };
    if (message.status !== 'error' || message.error?.code === MISSING_SESSION_CODE) {
      return { ok: false, message: 'Pesan ini tidak bisa dicoba lagi dari HP.' };
    }
    let needsConfirmation = false;
    try {
      if (await options.retry(conv, message, () => { needsConfirmation = true; })) return { ok: true };
    } catch {
      // Report a refusal without sending internal errors from the task queue to the phone.
    } finally {
      options.publish(conv, { force: true });
    }
    return { ok: false, message: needsConfirmation
      ? 'Percobaan ini perlu dikonfirmasi di Mac.'
      : 'Gagal mengantrekan percobaan ulang.' };
  }

  async function manageChat(command: HostCommand): Promise<RemoteCommandResult> {
    if (!text(command.payload.conversationId)) return NOT_FOUND;
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    try {
      if (command.type === 'rename_chat') {
        const title = text(command.payload.title);
        if (!title || title.length > 120) return { ok: false, message: 'Nama chat harus 1 sampai 120 karakter.' };
        await options.manageChats.rename(conv.id, title);
      } else if (command.type === 'pin_chat') {
        const { pinned } = command.payload;
        if (typeof pinned !== 'boolean') return { ok: false, message: 'Status sematan tidak valid.' };
        await options.manageChats.pin(conv.id, pinned);
      } else {
        await options.manageChats.archive(conv.id);
        watched.delete(conv.id);
        limits.delete(conv.id);
      }
      return { ok: true };
    } catch {
      return { ok: false, message: 'Gagal mengubah percakapan di Mac. Coba lagi.' };
    }
  }

  async function changeQueue(command: HostCommand): Promise<RemoteCommandResult> {
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    const action = toQueueAction(command.payload.action);
    if (!action) return { ok: false, message: 'Tindakan antrean tidak dikenal.' };
    watch(conv.id);
    await options.ensureLoaded(conv);
    if (!conv.loaded) return { ok: false, message: conv.loadError || 'Riwayat percakapan belum bisa dibuka di Mac.' };
    try {
      return await options.runQueueAction(conv, action, text(command.payload.itemId));
    } catch {
      return { ok: false, message: 'Antrean belum bisa diubah. Coba lagi.' };
    } finally {
      options.publish(conv, { force: true });
    }
  }

  function stop(command: HostCommand): RemoteCommandResult {
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    if (!conv.running) return { ok: false, message: 'Tidak ada giliran aktif untuk dihentikan.' };
    options.stop(conv);
    options.publish(conv);
    return { ok: true, message: 'Giliran dihentikan.' };
  }

  function answerApproval(command: HostCommand, allow: boolean): RemoteCommandResult {
    const approvalId = text(command.payload.approvalId);
    if (!approvalId) return { ok: false, message: 'ID persetujuan wajib diisi.' };
    const conv = text(command.payload.conversationId)
      ? resolve(command)
      : options.getConversations().find(item => item.messages.some(m => m.approvals?.some(a => a.id === approvalId)));
    if (!conv) return NOT_FOUND;
    const accepted = options.answerApproval(conv, approvalId, allow);
    options.publish(conv, { force: true });
    if (!accepted) return { ok: false, message: 'Permintaan persetujuan sudah selesai atau tidak ditemukan.' };
    options.onApprovalAnswered?.(allow);
    return { ok: true, message: allow ? 'Tindakan disetujui.' : 'Tindakan ditolak.' };
  }

  async function handle(deviceId: string, command: HostCommand): Promise<RemoteCommandResult> {
    // Reading history needs no CLI, so it works even when sending is blocked.
    if (command.type === 'open_conversation') return open(command);
    if (command.type === 'open_artifact') return openArtifact(deviceId, command);
    if (command.type === 'browser_snapshot') return browserSnapshot(deviceId, command);
    if (!options.isReady()) return { ok: false, message: 'Host belum siap menjalankan perintah.' };
    if (command.type === 'rename_chat' || command.type === 'pin_chat' || command.type === 'archive_chat') {
      return manageChat(command);
    }
    if (command.type === 'send_message' || command.type === 'new_chat') {
      const run = command.type === 'send_message' ? send : newChat;
      if (command.payload.attachmentIds === undefined) return run(command, deviceId);
      if (submittingFiles.size >= 2 || submittingFiles.has(deviceId)) {
        return { ok: false, message: 'Mac sedang memproses lampiran. Coba lagi sebentar.' };
      }
      submittingFiles.add(deviceId);
      try {
        return await run(command, deviceId);
      } catch {
        return INVALID_ATTACHMENTS;
      } finally {
        submittingFiles.delete(deviceId);
      }
    }
    if (command.type === 'retry_message') return retryMessage(command);
    if (command.type === 'set_model') return setModel(command);
    if (command.type === 'set_permission') return setPermission(command);
    if (command.type === 'refresh_quota') {
      options.refreshQuota();
      return { ok: true, message: 'Kuota sedang diperbarui.' };
    }
    if (command.type === 'queue_action') return changeQueue(command);
    if (command.type === 'stop_turn') return stop(command);
    if (command.type === 'approve' || command.type === 'deny') return answerApproval(command, command.type === 'approve');
    if (command.type === 'update_settings') {
      const hostName = text(command.payload.hostName).slice(0, 80);
      if (!hostName) return { ok: false, message: 'Nama host tidak valid.' };
      await options.updateHostName(hostName);
      return { ok: true, message: 'Pengaturan host diperbarui.' };
    }
    return { ok: false, message: 'Perintah remote tidak didukung.' };
  }

  return {
    handle,
    watchedIds: (): ReadonlySet<string> => watched,
    limitFor: (id: string): number => limits.get(id) ?? INITIAL_SNAPSHOT_MESSAGES,
  };
}
