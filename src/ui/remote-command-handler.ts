// Runs commands sent by a paired phone on this Mac, without changing which chat is open here.
import type { HostCommand } from '../core/remote/host-manager.js';
import type { ChatMessage, Conversation } from './state.js';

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
  submit: (conv: Conversation, text: string) => Promise<boolean>;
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
const NOT_FOUND: RemoteCommandResult = { ok: false, message: 'Percakapan tidak ditemukan di Mac.' };

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function createRemoteCommandHandler(options: RemoteCommandHandlerOptions) {
  const watched = new Set<string>();

  function watch(id: string): void {
    watched.delete(id);
    watched.add(id);
    while (watched.size > MAX_WATCHED) watched.delete(watched.values().next().value as string);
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
    await options.ensureLoaded(conv);
    options.publish(conv, { force: true });
    return conv.loaded
      ? { ok: true, message: 'Riwayat dikirim.' }
      : { ok: false, message: conv.loadError || 'Gagal membuka riwayat di Mac.' };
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

  async function send(command: HostCommand): Promise<RemoteCommandResult> {
    const prompt = text(command.payload.text);
    const questionMessageId = text(command.payload.questionMessageId);
    const dismissing = Boolean(questionMessageId) && command.payload.dismiss === true;
    if ((!prompt && !dismissing) || prompt.length > MAX_PROMPT_CHARS) return { ok: false, message: 'Pesan tidak valid.' };
    const conv = resolve(command);
    if (!conv) return NOT_FOUND;
    watch(conv.id);
    await options.ensureLoaded(conv);
    if (!conv.loaded) return { ok: false, message: conv.loadError || 'Riwayat percakapan belum bisa dibuka di Mac.' };
    if (questionMessageId) return answerQuestion(conv, command, questionMessageId);
    const accepted = await options.submit(conv, prompt);
    options.publish(conv, { force: true });
    return accepted
      ? { ok: true, message: 'Pesan dikirim ke agen.' }
      : { ok: false, message: 'Pesan belum bisa dikirim. Coba lagi.' };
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

  async function handle(_deviceId: string, command: HostCommand): Promise<RemoteCommandResult> {
    // Reading history needs no CLI, so it works even when sending is blocked.
    if (command.type === 'open_conversation') return open(command);
    if (!options.isReady()) return { ok: false, message: 'Host belum siap menjalankan perintah.' };
    if (command.type === 'send_message') return send(command);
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

  return { handle, watchedIds: (): ReadonlySet<string> => watched };
}
