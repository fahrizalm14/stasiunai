// Manages active peer Mac connection, WebSocket reconnect backoff, workspace refresh,
// and in-memory peer credentials (never written plaintext to disk).
import { createRemoteClient, type RemoteClientCredentials, type RemoteFetchFn } from '../core/remote/client.js';
import type { HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import type { RemoteHostProfile } from '../core/remote/types.js';
import { createRemotePeerView, type PeerConnectionState } from './remote-peer-view.js';

export interface PeerRuntimeOptions {
  messagesEl: HTMLElement;
  composerEl: HTMLElement;
  getWorkspace: (hostId: string) => HostWorkspaceSnapshot;
  setWorkspace: (hostId: string, workspace: HostWorkspaceSnapshot) => void;
  setHostStatus: (hostId: string, status: 'online' | 'offline') => void;
  switchToLocal: () => void;
  openPinDialog: (host: RemoteHostProfile, creds: RemoteClientCredentials) => void;
  notify: (message: string, opts?: { tone?: 'info' | 'success' | 'warning' | 'error' }) => void;
  fetchImpl?: RemoteFetchFn;
}

const MAX_PEER_EVENTS = 40;
const BASE_RECONNECT_MS = 1_500;
const MAX_RECONNECT_MS = 20_000;

function formatPeerEvent(event: unknown): string {
  if (!event || typeof event !== 'object') return 'Event remote diterima.';
  const rec = event as Record<string, unknown>;
  const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : '';
  const type = typeof rec.type === 'string' ? rec.type : 'event';
  const seq = typeof rec.seq === 'number' ? `#${rec.seq}` : '';
  if (label) return `${seq ? `${seq} ` : ''}${label}`;
  return `${type}${seq ? ` ${seq}` : ''}`;
}

export function createRemotePeerRuntime(options: PeerRuntimeOptions) {
  const credentials = new Map<string, RemoteClientCredentials>();
  let activeHost: RemoteHostProfile | null = null;
  let activeClient: ReturnType<typeof createRemoteClient> | null = null;
  let connection: PeerConnectionState = 'offline';
  let statusMessage = '';
  let selectedConversationId: string | null = null;
  let events: string[] = [];
  let reconnectTimer: number | null = null;
  let reconnectAttempt = 0;

  function clearReconnect(): void {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function disconnectStream(): void {
    clearReconnect();
    reconnectAttempt = 0;
    if (activeClient) {
      activeClient.disconnectWebSocket();
      activeClient = null;
    }
  }

  function buildClient(host: RemoteHostProfile): ReturnType<typeof createRemoteClient> | null {
    const creds = credentials.get(host.id);
    if (!host.url || !creds?.deviceToken) return null;
    return createRemoteClient({
      hostUrl: host.url,
      ...(creds.deviceId ? { deviceId: creds.deviceId } : {}),
      deviceToken: creds.deviceToken,
      ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      onCredentialsChanged: (next) => {
        credentials.set(host.id, { ...next, hostId: host.id, hostName: host.name });
      },
    });
  }

  function render(): void {
    if (!activeHost) {
      options.messagesEl.hidden = false;
      options.composerEl.hidden = false;
      view.render(null);
      return;
    }
    options.messagesEl.hidden = true;
    options.composerEl.hidden = true;
    const workspace = options.getWorkspace(activeHost.id);
    if (selectedConversationId && !workspace.conversations.some(c => c.id === selectedConversationId)) {
      selectedConversationId = workspace.conversations[0]?.id ?? null;
    } else if (!selectedConversationId && workspace.conversations.length > 0) {
      selectedConversationId = workspace.conversations[0]?.id ?? null;
    }
    view.render({
      host: activeHost,
      connection,
      workspace,
      selectedConversationId,
      ...(statusMessage ? { statusMessage } : {}),
      events,
    });
  }

  function scheduleReconnect(host: RemoteHostProfile): void {
    clearReconnect();
    if (!activeHost || activeHost.id !== host.id) return;
    if (connection === 'auth_required' || connection === 'locked') return;
    const delay = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * (2 ** Math.min(reconnectAttempt, 4)));
    reconnectAttempt += 1;
    connection = 'connecting';
    statusMessage = `Koneksi ke ${host.name} terputus. Menghubungkan ulang…`;
    render();
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      if (!activeHost || activeHost.id !== host.id) return;
      void connectAndSync(host);
    }, delay);
  }

  function handleAuthFailure(host: RemoteHostProfile, status: number, message?: string): boolean {
    if (status === 423) {
      clearReconnect();
      connection = 'locked';
      statusMessage = message ?? 'Perangkat ini terkunci setelah 3 kali salah PIN. Buka kunci dari Mac tujuan.';
      render();
      return true;
    }
    if (status === 401) {
      clearReconnect();
      connection = 'auth_required';
      statusMessage = message ?? 'Sesi remote berakhir. Masukkan PIN 6 digit untuk melanjutkan.';
      render();
      const creds = credentials.get(host.id) ?? { hostUrl: host.url ?? '', hostId: host.id, hostName: host.name };
      options.openPinDialog(host, creds);
      return true;
    }
    return false;
  }

  async function connectAndSync(host: RemoteHostProfile): Promise<void> {
    disconnectStream();
    const client = buildClient(host);
    if (!client) {
      connection = 'auth_required';
      statusMessage = 'Kredensial perangkat belum ada di sesi ini. Masukkan PIN atau lakukan pairing ulang lewat QR.';
      options.setHostStatus(host.id, 'offline');
      render();
      return;
    }
    activeClient = client;
    const creds = credentials.get(host.id);
    if (!creds?.sessionToken) {
      connection = 'auth_required';
      statusMessage = 'Masukkan PIN 6 digit untuk membuka workspace komputer ini.';
      render();
      return;
    }
    connection = 'connecting';
    statusMessage = '';
    render();

    try {
      const wsRes = await client.fetchWorkspace();
      if (!activeHost || activeHost.id !== host.id) return;
      if (!wsRes.ok || !wsRes.data?.workspace) {
        if (!handleAuthFailure(host, wsRes.status, wsRes.message)) {
          options.setHostStatus(host.id, 'offline');
          connection = 'offline';
          statusMessage = wsRes.message ?? 'Komputer tujuan tidak dapat dijangkau.';
          render();
          scheduleReconnect(host);
        }
        return;
      }

      options.setHostStatus(host.id, 'online');
      options.setWorkspace(host.id, wsRes.data.workspace);
      reconnectAttempt = 0;

      const socketRes = await client.connectBrowserWebSocket({
        onOpen: () => {
          if (!activeHost || activeHost.id !== host.id) return;
          connection = 'online';
          statusMessage = '';
          options.setHostStatus(host.id, 'online');
          render();
        },
        onEvent: (event) => {
          if (!activeHost || activeHost.id !== host.id) return;
          events = [...events, formatPeerEvent(event)].slice(-MAX_PEER_EVENTS);
          render();
        },
        onClose: () => {
          if (!activeHost || activeHost.id !== host.id) return;
          if (connection === 'auth_required' || connection === 'locked') return;
          options.setHostStatus(host.id, 'offline');
          scheduleReconnect(host);
        },
        onError: () => {
          if (!activeHost || activeHost.id !== host.id) return;
          options.setHostStatus(host.id, 'offline');
        },
      });
      if (!activeHost || activeHost.id !== host.id) return;
      if (!socketRes.ok) {
        if (!handleAuthFailure(host, socketRes.status, socketRes.message)) {
          connection = 'online';
          statusMessage = 'Workspace dimuat, tetapi stream langsung belum aktif.';
          render();
        }
        return;
      }
      connection = 'online';
      statusMessage = '';
      render();
    } catch {
      if (!activeHost || activeHost.id !== host.id) return;
      options.setHostStatus(host.id, 'offline');
      connection = 'offline';
      statusMessage = 'Tidak dapat terhubung ke komputer tujuan.';
      render();
      scheduleReconnect(host);
    }
  }

  const view = createRemotePeerView({
    onRefresh: async () => {
      if (activeHost) await connectAndSync(activeHost);
    },
    onSelectConversation: (convId) => {
      selectedConversationId = convId;
      render();
    },
    onSendMessage: async (conversationId, text) => {
      if (!activeHost || !activeClient) return;
      const res = await activeClient.sendCommand({
        type: 'send_message',
        payload: { text, ...(conversationId ? { conversationId } : {}) },
      });
      if (!res.ok) {
        if (!handleAuthFailure(activeHost, res.status, res.message)) {
          options.notify(res.message ?? 'Gagal mengirim pesan ke komputer tujuan.', { tone: 'error' });
        }
        return;
      }
      events = [...events, `Mengirim pesan: ${text.slice(0, 60)}`].slice(-MAX_PEER_EVENTS);
      render();
    },
    onStopTurn: async (conversationId) => {
      if (!activeHost || !activeClient) return;
      const res = await activeClient.sendCommand({
        type: 'stop_turn',
        payload: conversationId ? { conversationId } : {},
      });
      if (!res.ok) {
        if (!handleAuthFailure(activeHost, res.status, res.message)) {
          options.notify(res.message ?? 'Gagal menghentikan pekerjaan di komputer tujuan.', { tone: 'error' });
        }
        return;
      }
      events = [...events, 'Permintaan Stop dikirim ke host tujuan.'].slice(-MAX_PEER_EVENTS);
      render();
    },
    onAuthenticatePin: () => {
      if (!activeHost) return;
      const creds = credentials.get(activeHost.id) ?? {
        hostUrl: activeHost.url ?? '',
        hostId: activeHost.id,
        hostName: activeHost.name,
      };
      options.openPinDialog(activeHost, creds);
    },
    onDisconnect: async () => {
      if (!activeHost) return;
      const host = activeHost;
      try {
        await activeClient?.logout();
      } catch {
        // Ignore network error during disconnect; local state still clears session.
      }
      disconnectStream();
      const prev = credentials.get(host.id);
      if (prev) {
        credentials.set(host.id, { ...prev, sessionToken: undefined });
      }
      connection = 'auth_required';
      statusMessage = 'Terputus dari komputer tujuan. Masukkan PIN untuk masuk kembali.';
      render();
    },
    onBackToLocal: () => options.switchToLocal(),
  });

  return {
    el: view.el,
    getCredentials: (hostId: string) => credentials.get(hostId),
    onPaired(host: RemoteHostProfile, creds: { deviceId: string; deviceToken: string; sessionToken?: string }): void {
      credentials.set(host.id, {
        hostUrl: host.url ?? '',
        hostId: host.id,
        hostName: host.name,
        deviceId: creds.deviceId,
        deviceToken: creds.deviceToken,
        ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
      });
    },
    onPinAuthenticated(host: RemoteHostProfile, sessionToken: string): void {
      const prev = credentials.get(host.id);
      if (prev) {
        credentials.set(host.id, { ...prev, sessionToken });
      }
      if (activeHost && activeHost.id === host.id) {
        void connectAndSync(activeHost);
      }
    },
    onHostRemoved(hostId: string): void {
      credentials.delete(hostId);
      if (activeHost?.id === hostId) {
        disconnectStream();
        activeHost = null;
        events = [];
        selectedConversationId = null;
        render();
      }
    },
    onHostSwitched(host: RemoteHostProfile): void {
      if (host.isLocal) {
        disconnectStream();
        activeHost = null;
        events = [];
        selectedConversationId = null;
        statusMessage = '';
        render();
        return;
      }
      activeHost = host;
      events = [];
      selectedConversationId = null;
      void connectAndSync(host);
    },
    dispose(): void {
      disconnectStream();
    },
  };
}
