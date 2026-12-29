// Remote client served by the Mac to a phone browser: pairing, PIN, live connection and host commands.
import { consumePairingHashFromLocation, createRemoteClient, parsePairingInput, type ParsedPairingInput } from '../core/remote/client.js';
import { randomToken } from '../core/remote/crypto.js';
import { INITIAL_SNAPSHOT_MESSAGES, MAX_SNAPSHOT_MESSAGES, type RemoteConversationSnapshot } from '../core/remote/conversation-snapshot.js';
import type { HostCommand, HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import { defaultDeviceName, renderRemoteAuth, type RemoteAuthScreen } from './remote-browser-auth.js';
import { createRemoteConnection, type RemoteConnection } from './remote-browser-connection.js';
import { createHistoryLoader } from './remote-browser-history.js';
import { createRemoteBrowserModel } from './remote-browser-model.js';
import { createCommandId, createRemoteBrowserStorage } from './remote-browser-storage.js';
import { createRemoteWorkspace } from './remote-browser-workspace.js';
import { createRemoteBrowserUploads } from './remote-browser-uploads.js';
import { consumeChatIdFromLocation, createPendingChatStore, isOpenChatMessage } from './remote-notifications.js';
import { createToaster } from './toast.js';

export interface RemoteBrowserMountOptions {
  hostInfo?: { hostId?: string; hostName?: string };
}

type Notice = { text: string; tone: 'info' | 'error' };
interface Failure { status: number; code?: string; message?: string }

const PAIRING_POLL_MS = 1_500;
const OLDER_STEP = 30;
const RETRY_TIMEOUT_MS = 20_000;
/** How long a new chat may stay unanswered before the phone offers to send it again. */
const START_TIMEOUT_MS = 20_000;
/** Before a worktree is made the Mac also checks the repository, which is slow for a large one. */
const START_WORKTREE_TIMEOUT_MS = 60_000;
/** `fetch` rejects while the network is down; report that like any other refused request. */
const unreachable = () => ({
  ok: false, status: 0, data: undefined, message: 'Mac tidak dapat dihubungi. Periksa chat sebelum mengirim lagi.',
});
const isAuthFailure = (status: number) => status === 401 || status === 403 || status === 423;

export function mountRemoteBrowserApp(root: HTMLElement, options: RemoteBrowserMountOptions = {}): void {
  const origin = window.location.origin;
  const storage = createRemoteBrowserStorage(origin);
  const pendingChat = createPendingChatStore(origin, window.sessionStorage);
  const initialChatId = consumeChatIdFromLocation(window);
  if (initialChatId) pendingChat.set(initialChatId);
  let device = storage.loadDevice();
  let sessionToken = storage.loadSession();
  let pendingQr: ParsedPairingInput | null = consumePairingHashFromLocation();
  let hostName = device?.hostName ?? options.hostInfo?.hostName ?? 'Mac Remote';
  let screen: RemoteAuthScreen | 'workspace' = !device ? 'pair' : sessionToken ? 'workspace' : 'pin';
  let notice: Notice | null = null;
  let busy = false;
  let waiting = false;
  let pinRemaining: number | undefined;
  let connection: RemoteConnection = 'connecting';
  let ready = false;
  let disposed = false;
  let pairingTimer: number | undefined;
  const sentTexts = new Map<string, { conversationId: string; text: string }>();
  const fileCommands = new Map<string, (ack: { ok: boolean; message?: string }) => void>();
  const uploads = createRemoteBrowserUploads();
  const pendingRetries = new Map<string, { conversationId: string; messageId: string; timer: number }>();

  const limits = new Map<string, number>();
  let startTimer: number | undefined;

  const model = createRemoteBrowserModel();
  const toaster = createToaster(document.body);
  const client = createRemoteClient({
    hostUrl: origin,
    ...(device ? { deviceId: device.deviceId, deviceToken: device.deviceToken } : {}),
    ...(sessionToken ? { sessionToken } : {}),
    onCredentialsChanged(creds) {
      if (creds.deviceId && creds.deviceToken) {
        const hostId = creds.hostId ?? device?.hostId ?? options.hostInfo?.hostId;
        hostName = creds.hostName ?? hostName;
        device = { deviceId: creds.deviceId, deviceToken: creds.deviceToken, ...(hostId ? { hostId } : {}), hostName };
        storage.saveDevice(device);
      }
      sessionToken = creds.sessionToken ?? null;
      if (sessionToken) storage.saveSession(sessionToken);
      else storage.clearSession();
    },
  });

  const workspace = createRemoteWorkspace(model, {
    onSelect: openConversation,
    onNewChat() {
      history.stop();
      model.startDraft();
      render();
    },
    async onLoadOlder(id) {
      const count = model.active()?.messages.length ?? INITIAL_SNAPSHOT_MESSAGES;
      limits.set(id, Math.min(MAX_SNAPSHOT_MESSAGES, count + OLDER_STEP));
      if (await requestOpen(id)) return;
      workspace.olderFailed();
      render();
    },
    onSelectProject(projectId) {
      model.setDraftProject(projectId);
      render();
    },
    onSelectWorktree(useWorktree) {
      model.setDraftWorktree(useWorktree);
      render();
    },
    onQueueAction(conversationId, action, itemId) {
      void sendCommand('queue_action', { conversationId, action, ...(itemId ? { itemId } : {}) }, 'Gagal mengubah antrean.')
        .then(ok => { if (!ok) refreshHistory(conversationId); });
    },
    onRetryMessage: (conversationId, messageId) => void retryMessage(conversationId, messageId),
    isRetryPending,
    async onOpenArtifact(conversationId, messageId, path) {
      const transferId = randomToken(16);
      if (!await sendFileCommand('open_artifact', { conversationId, messageId, path, transferId }, 'Gagal membuka artefak.')) return null;
      const result = await client.downloadFile(transferId).catch(unreachable);
      if (!result.ok && !handleFailure(result)) toaster.show(result.message ?? 'File tidak tersedia.', { tone: 'error' });
      return result.data ?? null;
    },
    async onBrowserSnapshot(conversationId) {
      const transferId = randomToken(16);
      const ack = await sendFileCommandAck('browser_snapshot', { conversationId, transferId }, 'Belum ada halaman yang dibuka di chat ini.');
      if (!ack.ok) return { error: ack.message ?? 'Belum ada halaman yang dibuka di chat ini.' };
      let title = 'Browser chat';
      let takenAt = Date.now();
      if (ack.message) {
        try {
          const parsed = JSON.parse(ack.message) as { title?: unknown; takenAt?: unknown };
          if (typeof parsed.title === 'string' && parsed.title) title = parsed.title;
          if (typeof parsed.takenAt === 'number' && Number.isFinite(parsed.takenAt)) takenAt = parsed.takenAt;
        } catch {
          // Keep fallback metadata when the ack carries no JSON payload.
        }
      }
      const result = await client.downloadFile(transferId).catch(unreachable);
      if (!result.ok || !result.data) {
        if (!handleFailure(result)) return { error: result.message ?? 'Tampilan Browser tidak tersedia.' };
        return { error: 'Tampilan Browser tidak tersedia.' };
      }
      return { blob: result.data, title, takenAt };
    },
    onRenameChat: (conversationId, title) => sendCommand('rename_chat', { conversationId, title }, 'Gagal mengganti nama chat.'),
    onPinChat: (conversationId, pinned) => sendCommand('pin_chat', { conversationId, pinned }, 'Gagal mengubah sematan.'),
    onArchiveChat: conversationId => sendCommand('archive_chat', { conversationId }, 'Gagal mengarsipkan chat.'),
    onSelectModel(conversationId, agent, modelId, effort) {
      model.setModel(conversationId, agent, modelId, effort);
      render();
      if (model.isDraft(conversationId)) return;
      void sendCommand('set_model', { conversationId, agent, model: modelId, effort }, 'Gagal mengganti model.')
        .then(ok => { if (!ok) refreshHistory(conversationId); });
    },
    onSelectPermission(conversationId, permission) {
      model.setPermission(conversationId, permission);
      render();
      if (model.isDraft(conversationId)) return;
      void sendCommand('set_permission', { conversationId, permission }, 'Gagal mengganti izin.')
        .then(ok => { if (!ok) refreshHistory(conversationId); });
    },
    onRefreshQuota: () => void sendCommand('refresh_quota', {}, 'Gagal memperbarui kuota.'),
    onReload: () => openConversation(model.state.activeConversationId),
    onDisconnect: () => void disconnect(),
    onNotice: (message, tone) => toaster.show(message, { tone: tone ?? 'info' }),
    async onSend(conversationId, text, files, progress) {
      if (files.length) return sendWithAttachments(conversationId, text, files, progress);
      if (model.isDraft(conversationId)) return startChat(conversationId, text);
      const id = createCommandId();
      sentTexts.set(id, { conversationId, text });
      const ok = await sendCommand('send_message', { conversationId, text }, 'Gagal mengirim pesan.', id);
      if (!ok) sentTexts.delete(id);
      return ok;
    },
    onStop: conversationId => sendCommand('stop_turn', { conversationId }, 'Gagal menghentikan giliran.'),
    onAnswerApproval(conversationId, approvalId, allow) {
      void sendCommand(allow ? 'approve' : 'deny', { conversationId, approvalId }, 'Gagal mengirim keputusan.')
        .then(ok => { if (!ok) refreshHistory(conversationId); });
    },
    onAnswerQuestion: (conversationId, questionMessageId, text) =>
      sendCommand('send_message', { conversationId, questionMessageId, text }, 'Gagal mengirim jawaban.'),
    onDismissQuestion(conversationId, questionMessageId) {
      void sendCommand('send_message', { conversationId, questionMessageId, dismiss: true }, 'Gagal melewati pertanyaan.');
    },
  });

  const history = createHistoryLoader({
    async fetch(id) {
      const res = await client.fetchConversation<RemoteConversationSnapshot>(id).catch(unreachable);
      if (res.ok && res.data) return { snapshot: res.data.conversation };
      return handleFailure(res) ? { stopped: true } : { missing: res.status === 404 };
    },
    requestOpen,
    isActive: id => screen === 'workspace' && model.state.activeConversationId === id,
    apply(snapshot) {
      model.applySnapshot(snapshot);
      render();
      return snapshot.loaded;
    },
    fail(id, message) {
      const conv = model.state.conversations.find(item => item.id === id);
      if (!conv || conv.loaded) return;
      conv.loadError = message;
      render();
    },
  });

  function requestOpen(id: string): Promise<boolean> {
    const limit = limits.get(id) ?? INITIAL_SNAPSHOT_MESSAGES;
    return sendCommand('open_conversation', { conversationId: id, limit }, 'Gagal meminta riwayat dari Mac.');
  }

  /** A draft has no history on the Mac yet. */
  function refreshHistory(id: string): void {
    if (id && !model.isDraft(id)) void history.refresh(id);
  }

  function render(): void {
    if (disposed) return;
    if (screen === 'workspace') {
      if (workspace.el.parentElement !== root) root.replaceChildren(workspace.el);
      workspace.render({ hostName, connection, ready });
      return;
    }
    renderRemoteAuth(root, { screen, hostName, busy, waiting, hasQr: Boolean(pendingQr), pinRemaining, notice }, {
      onRequestPairing: name => { if (pendingQr) void startPairing(pendingQr, name); },
      onPairFromText(value, name) {
        try {
          void startPairing(parsePairingInput(value, origin), name);
        } catch (err) {
          show('pair', { text: err instanceof Error ? err.message : 'Format pairing tidak valid.', tone: 'error' });
        }
      },
      onSubmitPin: pin => void submitPin(pin),
      onForgetDevice() {
        storage.clearDevice();
        device = null;
        show('pair', { text: 'Data pairing dihapus dari browser ini.', tone: 'info' });
      },
      onRetryLocked: () => show('pin', { text: 'Masukkan PIN setelah kunci dibuka dari Mac.', tone: 'info' }),
    });
  }

  function show(next: typeof screen, nextNotice: Notice | null = null): void {
    screen = next;
    notice = nextNotice;
    render();
  }

  function stopLive(): void {
    workspace.closeDiff();
    workspace.closeArtifact();
    workspace.closeBrowser();
    workspace.closeNotifications();
    live.stop();
    history.stop();
    for (const retry of pendingRetries.values()) window.clearTimeout(retry.timer);
    pendingRetries.clear();
  }

  function clearWorkspace(): void {
    window.clearTimeout(startTimer);
    limits.clear();
    model.clear();
    uploads.clear();
    workspace.clearDrafts();
    for (const resolve of fileCommands.values()) resolve({ ok: false });
    fileCommands.clear();
    sentTexts.clear();
    ready = false;
  }

  /** Leave the workspace when the host refuses this device; returns false for ordinary errors. */
  function handleFailure(res: Failure): boolean {
    if (!isAuthFailure(res.status)) return false;
    stopLive();
    const outcome = storage.handleAuthFailure(res.code, res.status);
    sessionToken = null;
    clearWorkspace();
    if (outcome === 'revoked') {
      device = null;
      show('pair', { text: 'Perangkat ini telah dicabut atau dihapus dari Mac. Lakukan pairing ulang lewat QR baru.', tone: 'error' });
    } else if (outcome === 'locked') {
      show('locked');
    } else {
      show(device ? 'pin' : 'pair', device ? { text: 'Sesi berakhir. Masukkan PIN untuk melanjutkan.', tone: 'info' } : null);
    }
    return true;
  }

  // ---- Host data ----

  async function refreshWorkspace(): Promise<void> {
    const res = await client.fetchWorkspace().catch(unreachable);
    if (disposed || screen !== 'workspace') return;
    if (!res.ok || !res.data) {
      // An unreachable Mac is already shown by the connection status.
      if (!handleFailure(res) && res.status !== 0) toaster.show(res.message ?? 'Gagal memuat data host.', { tone: 'error' });
      return;
    }
    const data = res.data as { host?: { name?: string }; workspace: HostWorkspaceSnapshot };
    hostName = data.host?.name ?? hostName;
    const before = model.state.activeConversationId;
    model.applyWorkspace(data.workspace);
    const targetChatId = pendingChat.get();
    if (targetChatId) {
      pendingChat.clear();
      if (model.state.conversations.some(item => item.id === targetChatId)) {
        model.select(targetChatId);
      }
    }
    ready = true;
    render();
    const active = model.active();
    if (active && !model.isDraft(active.id) && (active.id !== before || !active.loaded && !active.loadError)) history.open(active.id);
  }

  function openConversation(id: string): void {
    if (!model.select(id)) return;
    const conv = model.active();
    if (conv) delete conv.loadError;
    render();
    history.open(id);
  }

  /** Create the chat on the Mac together with its first message. */
  async function sendWithAttachments(conversationId: string, text: string, files: File[], progress: (message: string) => void) {
    const session = client.getCredentials().sessionToken;
    if (!session || connection !== 'online') return false;
    const attachmentPayload = await uploads.prepare(conversationId, text, files, async file => {
      if (session !== client.getCredentials().sessionToken) return null;
      const res = await client.uploadFile(file).catch(unreachable);
      if (res.ok) return res.data?.id ?? null;
      if (!handleFailure(res)) toaster.show(res.message ?? 'Lampiran gagal diunggah.', { tone: 'error' });
      return null;
    }, progress);
    if (!attachmentPayload || session !== client.getCredentials().sessionToken) return false;
    const ok = model.isDraft(conversationId)
      ? await startChat(conversationId, text, attachmentPayload)
      : await sendFileCommand('send_message', { conversationId, text, ...attachmentPayload }, 'Gagal mengirim lampiran.', START_WORKTREE_TIMEOUT_MS);
    if (ok) uploads.complete(conversationId);
    return ok;
  }

  async function startChat(conversationId: string, text: string, attachments?: Record<string, unknown>): Promise<boolean> {
    const draft = model.state.conversations.find(item => item.id === conversationId);
    if (!draft || !model.isDraft(conversationId)) return false;
    const useWorktree = draft.workdirMode === 'worktree';
    const payload = {
      conversationId, projectId: draft.projectId, text, ...attachments,
      ...(useWorktree ? { worktree: true } : {}),
      ...(draft.permissionOverride ? { permission: draft.activePermission } : {}),
      // Without a known model the Mac uses its own defaults.
      ...(draft.activeModel ? { agent: draft.activeAgent, model: draft.activeModel, effort: draft.activeEffort } : {}),
    };
    const timeout = useWorktree ? START_WORKTREE_TIMEOUT_MS : START_TIMEOUT_MS;
    model.setDraftSent(true);
    render();
    if (attachments) {
      const ok = await sendFileCommand('new_chat', payload, 'Gagal memulai chat baru.', START_WORKTREE_TIMEOUT_MS);
      if (ok) void refreshWorkspace();
      else if (model.isDraft(conversationId)) reopenDraft(conversationId, text);
      return ok;
    }
    const id = createCommandId();
    sentTexts.set(id, { conversationId, text });
    const ok = await sendCommand('new_chat', payload, 'Gagal memulai chat baru.', id);
    if (!ok) {
      sentTexts.delete(id);
      model.setDraftSent(false);
      render();
      return false;
    }
    window.clearTimeout(startTimer);
    startTimer = window.setTimeout(() => {
      if (!model.isDraft(conversationId) || !sentTexts.delete(id)) return;
      reopenDraft(conversationId, text);
      toaster.show('Mac belum memulai chat ini. Pastikan aplikasi StasiunAI terbuka, lalu kirim lagi.', { tone: 'error' });
    }, timeout);
    return true;
  }

  function reopenDraft(conversationId: string, text: string): void {
    model.setDraftSent(false);
    render();
    workspace.restoreDraft(conversationId, text);
  }

  async function sendCommand(type: HostCommand['type'], payload: Record<string, unknown>, failure: string, id = createCommandId()): Promise<boolean> {
    const res = await client.sendCommand({ id, type, payload }).catch(unreachable);
    if (res.ok) return true;
    if (!handleFailure(res)) toaster.show(res.message ?? failure, { tone: 'error' });
    return false;
  }

  async function sendFileCommandAck(
    type: HostCommand['type'], payload: Record<string, unknown>, failure: string, timeout = RETRY_TIMEOUT_MS,
  ): Promise<{ ok: boolean; message?: string }> {
    const id = createCommandId();
    let timer: number | undefined;
    const acknowledged = new Promise<{ ok: boolean; message?: string }>(resolve => {
      fileCommands.set(id, resolve);
      timer = window.setTimeout(() => resolve({ ok: false, message: 'Mac belum mengonfirmasi perintah. Coba lagi.' }), timeout);
    });
    try {
      // Register the waiter before the POST, since the host can acknowledge before the HTTP response.
      if (!await sendCommand(type, payload, failure, id)) return { ok: false, message: failure };
      return await acknowledged;
    } finally {
      window.clearTimeout(timer);
      fileCommands.delete(id);
    }
  }

  async function sendFileCommand(
    type: HostCommand['type'], payload: Record<string, unknown>, failure: string, timeout = RETRY_TIMEOUT_MS,
  ): Promise<boolean> {
    const result = await sendFileCommandAck(type, payload, failure, timeout);
    if (!result.ok && screen === 'workspace') toaster.show(result.message ?? failure, { tone: 'error' });
    return result.ok;
  }

  function isRetryPending(conversationId: string, messageId: string): boolean {
    for (const retry of pendingRetries.values()) {
      if (retry.conversationId === conversationId && retry.messageId === messageId) return true;
    }
    return false;
  }

  function finishRetry(id: string): void {
    const retry = pendingRetries.get(id);
    if (!retry) return;
    window.clearTimeout(retry.timer);
    pendingRetries.delete(id);
    render();
  }

  async function retryMessage(conversationId: string, messageId: string): Promise<void> {
    if (isRetryPending(conversationId, messageId)) return;
    const id = createCommandId();
    const timer = window.setTimeout(() => {
      finishRetry(id);
      toaster.show('Belum ada jawaban dari Mac. Periksa chat sebelum mencoba lagi.', { tone: 'error' });
      refreshHistory(conversationId);
    }, RETRY_TIMEOUT_MS);
    pendingRetries.set(id, { conversationId, messageId, timer });
    render();
    if (!await sendCommand('retry_message', { conversationId, messageId }, 'Gagal meminta percobaan ulang.', id)) {
      finishRetry(id);
    }
  }

  function onEvent(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const event = raw as Record<string, unknown>;
    const activeId = model.state.activeConversationId;
    if (event.type === 'ready') {
      void refreshWorkspace();
      refreshHistory(activeId);
    } else if (event.type === 'workspace_updated') {
      void refreshWorkspace();
    } else if (event.type === 'command_ack') {
      const fileCommand = typeof event.commandId === 'string' ? fileCommands.get(event.commandId) : undefined;
      if (fileCommand) {
        fileCommand({ ok: event.ok === true, ...(typeof event.message === 'string' ? { message: event.message } : {}) });
        refreshHistory(activeId);
        return;
      }
      const sent = typeof event.commandId === 'string' ? sentTexts.get(event.commandId) : undefined;
      if (typeof event.commandId === 'string') {
        sentTexts.delete(event.commandId);
        finishRetry(event.commandId);
      }
      // Success is visible in the chat itself; only a refusal needs words.
      if (event.ok === false) {
        if (sent && model.isDraft(sent.conversationId)) reopenDraft(sent.conversationId, sent.text);
        else if (sent) workspace.restoreDraft(sent.conversationId, sent.text);
        workspace.olderFailed();
        toaster.show(typeof event.message === 'string' && event.message ? event.message : 'Mac menolak perintah.', { tone: 'error' });
      }
      if (event.ok !== false && sent && model.isDraft(sent.conversationId)) void refreshWorkspace();
      refreshHistory(activeId);
    } else if (typeof event.conversationId === 'string' && event.conversationId === activeId) {
      refreshHistory(activeId);
    }
  }

  // ---- Live connection ----

  const live = createRemoteConnection({
    async open(hooks) {
      const result = await client.connectBrowserWebSocket({ ...hooks, onError: () => {} });
      // A refusal for an abandoned attempt says nothing about the current session.
      if (!result.ok && hooks.shouldOpen()) handleFailure(result);
      return result.ok;
    },
    close: () => client.disconnectWebSocket(),
    onStatus(next) {
      connection = next;
      render();
    },
    onEvent,
    // The host ended this session; the next request reports why.
    onSessionClosed: () => void refreshWorkspace(),
    onVisible() {
      void refreshWorkspace();
      refreshHistory(model.state.activeConversationId);
    },
  });

  function enterWorkspace(): void {
    connection = 'connecting';
    show('workspace');
    void refreshWorkspace();
    live.start();
  }

  async function disconnect(): Promise<void> {
    stopLive();
    await client.logout().catch(() => undefined);
    storage.clearSession();
    sessionToken = null;
    clearWorkspace();
    show('pin', { text: 'Koneksi diputuskan.', tone: 'info' });
  }

  // ---- Pairing and PIN ----

  async function startPairing(qr: ParsedPairingInput, deviceName: string): Promise<void> {
    window.clearTimeout(pairingTimer);
    pendingQr = qr;
    busy = true;
    render();
    const res = await client.requestPairing(qr, deviceName);
    busy = false;
    waiting = res.ok;
    if (!res.ok) {
      show('pair', { text: res.message ?? 'Gagal mengirim permintaan pairing.', tone: 'error' });
      return;
    }
    show('pair', { text: `Setujui permintaan "${deviceName}" di aplikasi StasiunAI pada Mac.`, tone: 'info' });
    void pollPairing(qr);
  }

  async function pollPairing(qr: ParsedPairingInput): Promise<void> {
    const claim = await client.claimPairing(qr.challengeId, qr.token);
    if (disposed || pendingQr !== qr) return;
    if (claim.ok && claim.data?.deviceId && claim.data.deviceToken) {
      waiting = false;
      pendingQr = null;
      show('pin', { text: 'Pairing disetujui.', tone: 'info' });
    } else if (claim.pending) {
      pairingTimer = window.setTimeout(() => void pollPairing(qr), PAIRING_POLL_MS);
    } else {
      waiting = false;
      pendingQr = null;
      show('pair', { text: claim.message ?? 'Permintaan pairing ditolak atau kedaluwarsa.', tone: 'error' });
    }
  }

  async function submitPin(pin: string): Promise<void> {
    if (busy) return;
    if (!/^\d{6}$/.test(pin)) {
      show('pin', { text: 'PIN harus tepat 6 digit angka.', tone: 'error' });
      return;
    }
    busy = true;
    show('pin');
    const res = await client.authenticateWithPin(pin);
    busy = false;
    if (res.ok && res.data?.sessionToken) {
      pinRemaining = undefined;
      enterWorkspace();
      return;
    }
    if (res.status === 423 || res.code === 'DEVICE_LOCKED' || res.code === 'DEVICE_REVOKED' || res.code === 'UNPAIRED') {
      handleFailure({ ...res, status: res.status === 423 ? 423 : 403 });
      return;
    }
    pinRemaining = res.remainingAttempts;
    show('pin', { text: res.message ?? 'PIN salah.', tone: 'error' });
  }

  function onServiceWorkerMessage(event: MessageEvent): void {
    if (!isOpenChatMessage(event.data)) return;
    const conversationId = event.data.conversationId;
    if (screen === 'workspace' && ready && model.state.conversations.some(item => item.id === conversationId)) {
      pendingChat.clear();
      openConversation(conversationId);
      return;
    }
    pendingChat.set(conversationId);
  }
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
  sw?.addEventListener?.('message', onServiceWorkerMessage);

  window.addEventListener('beforeunload', () => {
    disposed = true;
    window.clearTimeout(pairingTimer);
    sw?.removeEventListener?.('message', onServiceWorkerMessage);
    stopLive();
  });

  if (screen === 'workspace') enterWorkspace();
  else {
    render();
    if (screen === 'pair' && pendingQr) void startPairing(pendingQr, defaultDeviceName());
  }
}
