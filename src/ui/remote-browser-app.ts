// Remote client served by the Mac to a phone browser: pairing, PIN, live connection and host commands.
import { consumePairingHashFromLocation, createRemoteClient, parsePairingInput, type ParsedPairingInput } from '../core/remote/client.js';
import type { RemoteConversationSnapshot } from '../core/remote/conversation-snapshot.js';
import type { HostCommand, HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import { defaultDeviceName, renderRemoteAuth, type RemoteAuthScreen } from './remote-browser-auth.js';
import { createHistoryLoader } from './remote-browser-history.js';
import { createRemoteBrowserModel } from './remote-browser-model.js';
import { createCommandId, createRemoteBrowserStorage } from './remote-browser-storage.js';
import { createRemoteWorkspace, type RemoteConnection } from './remote-browser-workspace.js';
import { createToaster } from './toast.js';

export interface RemoteBrowserMountOptions {
  hostInfo?: { hostId?: string; hostName?: string };
}

type Notice = { text: string; tone: 'info' | 'error' };
interface Failure { status: number; code?: string; message?: string }

const PAIRING_POLL_MS = 1_500;
const isAuthFailure = (status: number) => status === 401 || status === 403 || status === 423;

export function mountRemoteBrowserApp(root: HTMLElement, options: RemoteBrowserMountOptions = {}): void {
  const origin = window.location.origin;
  const storage = createRemoteBrowserStorage(origin);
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
  let attempt = 0;
  let reconnectTimer: number | undefined;
  let pairingTimer: number | undefined;
  const sentTexts = new Map<string, { conversationId: string; text: string }>();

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
    onReload: () => openConversation(model.state.activeConversationId),
    onDisconnect: () => void disconnect(),
    async onSend(conversationId, text) {
      const id = createCommandId();
      sentTexts.set(id, { conversationId, text });
      const ok = await sendCommand('send_message', { conversationId, text }, 'Gagal mengirim pesan.', id);
      if (!ok) sentTexts.delete(id);
      return ok;
    },
    onStop: conversationId => sendCommand('stop_turn', { conversationId }, 'Gagal menghentikan giliran.'),
    onAnswerApproval(conversationId, approvalId, allow) {
      void sendCommand(allow ? 'approve' : 'deny', { conversationId, approvalId }, 'Gagal mengirim keputusan.')
        .then(ok => { if (!ok) void history.refresh(conversationId); });
    },
    onAnswerQuestion: (conversationId, questionMessageId, text) =>
      sendCommand('send_message', { conversationId, questionMessageId, text }, 'Gagal mengirim jawaban.'),
    onDismissQuestion(conversationId, questionMessageId) {
      void sendCommand('send_message', { conversationId, questionMessageId, dismiss: true }, 'Gagal melewati pertanyaan.');
    },
  });

  const history = createHistoryLoader({
    async fetch(id) {
      const res = await client.fetchConversation<RemoteConversationSnapshot>(id);
      if (res.ok && res.data) return { snapshot: res.data.conversation };
      return handleFailure(res) ? { stopped: true } : { missing: res.status === 404 };
    },
    requestOpen: id => sendCommand('open_conversation', { conversationId: id }, 'Gagal meminta riwayat dari Mac.'),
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
    window.clearTimeout(reconnectTimer);
    history.stop();
    client.disconnectWebSocket();
  }

  function clearWorkspace(): void {
    model.clear();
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
      show('pair', { text: 'Akses perangkat ini telah dicabut dari Mac. Lakukan pairing ulang lewat QR baru.', tone: 'error' });
    } else if (outcome === 'locked') {
      show('locked');
    } else {
      show(device ? 'pin' : 'pair', device ? { text: 'Sesi berakhir. Masukkan PIN untuk melanjutkan.', tone: 'info' } : null);
    }
    return true;
  }

  // ---- Host data ----

  async function refreshWorkspace(): Promise<void> {
    const res = await client.fetchWorkspace();
    if (disposed || screen !== 'workspace') return;
    if (!res.ok || !res.data) {
      if (!handleFailure(res)) toaster.show(res.message ?? 'Gagal memuat data host.', { tone: 'error' });
      return;
    }
    const data = res.data as { host?: { name?: string }; workspace: HostWorkspaceSnapshot };
    hostName = data.host?.name ?? hostName;
    const before = model.state.activeConversationId;
    model.applyWorkspace(data.workspace);
    ready = true;
    render();
    const active = model.active();
    if (active && (active.id !== before || !active.loaded && !active.loadError)) history.open(active.id);
  }

  function openConversation(id: string): void {
    if (!model.select(id)) return;
    const conv = model.active();
    if (conv) delete conv.loadError;
    render();
    history.open(id);
  }

  async function sendCommand(type: HostCommand['type'], payload: Record<string, unknown>, failure: string, id = createCommandId()): Promise<boolean> {
    const res = await client.sendCommand({ id, type, payload });
    if (res.ok) return true;
    if (!handleFailure(res)) toaster.show(res.message ?? failure, { tone: 'error' });
    return false;
  }

  function onEvent(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const event = raw as Record<string, unknown>;
    const activeId = model.state.activeConversationId;
    if (event.type === 'ready') {
      void refreshWorkspace();
      if (activeId) void history.refresh(activeId);
    } else if (event.type === 'workspace_updated') {
      void refreshWorkspace();
    } else if (event.type === 'command_ack') {
      const sent = typeof event.commandId === 'string' ? sentTexts.get(event.commandId) : undefined;
      if (typeof event.commandId === 'string') sentTexts.delete(event.commandId);
      // Success is visible in the chat itself; only a refusal needs words.
      if (event.ok === false) {
        if (sent) workspace.restoreDraft(sent.conversationId, sent.text);
        toaster.show(typeof event.message === 'string' && event.message ? event.message : 'Mac menolak perintah.', { tone: 'error' });
      }
      if (activeId) void history.refresh(activeId);
    } else if (typeof event.conversationId === 'string' && event.conversationId === activeId) {
      void history.refresh(activeId);
    }
  }

  // ---- Live connection ----

  function scheduleReconnect(): void {
    window.clearTimeout(reconnectTimer);
    if (disposed || screen !== 'workspace' || !sessionToken) return;
    connection = 'offline';
    render();
    reconnectTimer = window.setTimeout(() => void connect(), Math.min(10_000, 1_000 * 1.6 ** attempt));
    attempt += 1;
  }

  async function connect(): Promise<void> {
    window.clearTimeout(reconnectTimer);
    if (disposed || screen !== 'workspace') return;
    const result = await client.connectBrowserWebSocket({
      onOpen() {
        attempt = 0;
        connection = 'online';
        render();
      },
      onEvent,
      onClose(code) {
        // 4001: the host ended this session; the next request reports why.
        if (code === 4001) void refreshWorkspace();
        scheduleReconnect();
      },
      onError: () => {},
    });
    if (!result.ok && !handleFailure(result)) scheduleReconnect();
  }

  function enterWorkspace(): void {
    connection = 'connecting';
    attempt = 0;
    show('workspace');
    void refreshWorkspace().then(connect);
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
    if (res.status === 423 || res.code === 'DEVICE_LOCKED' || res.code === 'DEVICE_REVOKED') {
      handleFailure({ ...res, status: res.status === 423 ? 423 : 403 });
      return;
    }
    pinRemaining = res.remainingAttempts;
    show('pin', { text: res.message ?? 'PIN salah.', tone: 'error' });
  }

  window.addEventListener('beforeunload', () => {
    disposed = true;
    window.clearTimeout(pairingTimer);
    stopLive();
  });
  // Phones freeze background tabs, so catch up as soon as the page is visible again.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || screen !== 'workspace') return;
    if (connection !== 'online') {
      attempt = 0;
      void connect();
    }
    void refreshWorkspace();
    if (model.state.activeConversationId) void history.refresh(model.state.activeConversationId);
  });

  if (screen === 'workspace') enterWorkspace();
  else {
    render();
    if (screen === 'pair' && pendingQr) void startPairing(pendingQr, defaultDeviceName());
  }
}
