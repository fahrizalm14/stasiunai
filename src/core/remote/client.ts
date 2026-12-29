// Remote HTTP/WebSocket client transport for connecting a phone or peer Mac to a StasiunAI host.
// Security boundaries:
// - Accepts only https:// URLs or loopback http:// (127.0.0.1 / localhost / [::1]).
// - Never places device tokens, session tokens, pairing tokens, or PINs in URL query strings.
// - Deduplicates events across reconnects via createReconnectTracker() so messages never duplicate.
import { createReconnectTracker, type ReconnectEvent } from './background-service.js';
import type { HostCommand, HostWorkspaceSnapshot } from './host-manager.js';

export interface ParsedPairingQr {
  version: 1;
  challengeId: string;
  token: string;
  hostId: string;
  hostName: string;
  hostUrl: string;
  expiresAt: number;
}

export interface ParsedPairingInput {
  challengeId: string;
  token: string;
  hostUrl: string;
  hostId?: string;
  hostName?: string;
  expiresAt?: number;
}

export interface RemoteClientCredentials {
  hostUrl: string;
  hostId?: string;
  hostName?: string;
  deviceId?: string;
  deviceToken?: string;
  sessionToken?: string;
}

export interface RemoteClientResult<T> {
  ok: boolean;
  status: number;
  code?: string;
  message?: string;
  remainingAttempts?: number;
  pending?: boolean;
  data?: T;
}

export interface RemoteWebSocketHooks {
  onEvent: (event: unknown) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (error: Error) => void;
  onOpen?: () => void;
  /** The host is alive; heartbeats are not events and never reach `onEvent`. */
  onHeartbeat?: () => void;
  /** Optional custom WebSocket factory (useful for tests or runtimes supporting upgrade headers). */
  createSocket?: (url: string, headers: Record<string, string>) => RemoteClientSocket;
}

export interface RemoteClientSocket {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  addEventListener: (type: 'open' | 'message' | 'close' | 'error', handler: (event: unknown) => void) => void;
}

export type RemoteFetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface RemoteClientOptions {
  hostUrl: string;
  deviceId?: string;
  deviceToken?: string;
  sessionToken?: string;
  fetchImpl?: RemoteFetchFn;
  onCredentialsChanged?: (creds: RemoteClientCredentials) => void;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

/** Validate and normalize a Remote host origin, stripping any path, query, or fragment. */
export function normalizeRemoteHostUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('URL host Remote wajib diisi.');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL host Remote tidak valid.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('URL host Remote tidak boleh memuat query atau token.');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error('Gunakan HTTPS untuk host Remote (HTTP hanya diizinkan pada loopback lokal).');
  }
  return parsed.origin;
}

/** Safely parse and validate a QR pairing payload produced by a StasiunAI host. */
export function parsePairingQrPayload(raw: string): ParsedPairingQr {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    throw new Error('Format QR pairing tidak valid.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Format QR pairing tidak valid.');
  }
  const obj = parsed as Record<string, unknown>;
  const version = obj.v ?? obj.version;
  if (version !== 1) throw new Error('Versi QR pairing tidak didukung.');
  const challengeId = typeof obj.challengeId === 'string' ? obj.challengeId.trim() : '';
  const token = typeof obj.token === 'string' ? obj.token.trim() : '';
  const hostId = typeof obj.hostId === 'string' ? obj.hostId.trim() : '';
  const hostName = typeof obj.hostName === 'string' ? obj.hostName.trim() : 'Mac Remote';
  const hostUrlRaw = typeof obj.url === 'string'
    ? obj.url.trim()
    : (typeof obj.hostUrl === 'string' ? obj.hostUrl.trim() : '');
  const expiresAt = typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt) ? obj.expiresAt : 0;
  if (!challengeId || !token || !hostId || !hostUrlRaw || !expiresAt) {
    throw new Error('Data QR pairing tidak lengkap.');
  }
  return {
    version: 1,
    challengeId,
    token,
    hostId,
    hostName: hostName.slice(0, 80),
    hostUrl: normalizeRemoteHostUrl(hostUrlRaw),
    expiresAt,
  };
}

/**
 * Parse either a `#pair=<challengeId>.<token>` link/fragment (preferred for iOS/Android camera QR)
 * or a legacy JSON QR payload. Secrets stay in the URL fragment so servers never receive them.
 */
export function parsePairingInput(raw: string, fallbackOrigin?: string): ParsedPairingInput {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Data pairing tidak boleh kosong.');

  if (trimmed.startsWith('{')) {
    return parsePairingQrPayload(trimmed);
  }

  let hash = '';
  let origin = '';
  if (trimmed.startsWith('#pair=') || trimmed.startsWith('pair=')) {
    hash = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
    origin = fallbackOrigin ? normalizeRemoteHostUrl(fallbackOrigin) : '';
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Format link atau QR pairing tidak valid.');
    }
    origin = normalizeRemoteHostUrl(parsed.origin);
    hash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  }

  const params = new URLSearchParams(hash);
  const pairValue = (params.get('pair') ?? '').trim();
  const dot = pairValue.indexOf('.');
  if (dot <= 0 || dot >= pairValue.length - 1) {
    throw new Error('Link pairing tidak lengkap.');
  }
  const challengeId = pairValue.slice(0, dot).trim();
  const token = pairValue.slice(dot + 1).trim();
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(challengeId) || !/^[a-zA-Z0-9_-]{12,256}$/.test(token)) {
    throw new Error('Format kode pairing tidak valid.');
  }
  if (!origin) {
    throw new Error('URL host pairing tidak ditemukan.');
  }
  return { challengeId, token, hostUrl: origin };
}

/** Read `#pair=...` from location.hash once and immediately strip it from browser history. */
export function consumePairingHashFromLocation(loc: Pick<Location, 'hash' | 'origin' | 'pathname' | 'search'> = window.location): ParsedPairingInput | null {
  if (!loc.hash || !loc.hash.includes('pair=')) return null;
  let parsed: ParsedPairingInput | null = null;
  try {
    parsed = parsePairingInput(loc.hash, loc.origin);
  } catch {
    parsed = null;
  }
  try {
    window.history.replaceState(null, '', `${loc.pathname}${loc.search}`);
  } catch { /* ignore history restrictions */ }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReconnectEvent(value: unknown): value is ReconnectEvent {
  return isRecord(value)
    && typeof value.turnId === 'string'
    && typeof value.seq === 'number'
    && Number.isInteger(value.seq)
    && value.seq >= 0;
}

export function createRemoteClient(options: RemoteClientOptions) {
  const hostUrl = normalizeRemoteHostUrl(options.hostUrl);
  const fetchFn = options.fetchImpl ?? fetch;
  const tracker = createReconnectTracker();
  let hostId: string | undefined;
  let hostName: string | undefined;
  let deviceId = options.deviceId;
  let deviceToken = options.deviceToken;
  let sessionToken = options.sessionToken;
  let activeSocket: RemoteClientSocket | null = null;

  function notifyCreds(): void {
    options.onCredentialsChanged?.({
      hostUrl,
      ...(hostId ? { hostId } : {}),
      ...(hostName ? { hostName } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(deviceToken ? { deviceToken } : {}),
      ...(sessionToken ? { sessionToken } : {}),
    });
  }

  function authHeaders(includeSession = true): Record<string, string> {
    const headers: Record<string, string> = {};
    if (deviceToken) headers['x-stasiun-device-token'] = deviceToken;
    if (includeSession && sessionToken) headers['x-stasiun-session-token'] = sessionToken;
    return headers;
  }

  async function parseResponse<T>(response: Response): Promise<RemoteClientResult<T>> {
    let body: Record<string, unknown> = {};
    try {
      const json: unknown = await response.json();
      if (isRecord(json)) body = json;
    } catch {
      // Leave body empty on non-JSON error responses.
    }
    const base: RemoteClientResult<T> = {
      ok: response.ok && body.ok !== false,
      status: response.status,
      ...(typeof body.code === 'string' ? { code: body.code } : {}),
      ...(typeof body.message === 'string' ? { message: body.message } : {}),
      ...(typeof body.remainingAttempts === 'number' ? { remainingAttempts: body.remainingAttempts } : {}),
      ...(body.pending === true ? { pending: true } : {}),
    };
    if (base.ok) base.data = body as T;
    return base;
  }

  return {
    async uploadFile(file: Blob): Promise<RemoteClientResult<{ id: string }>> {
      const res = await fetchFn(`${hostUrl}/remote/files`, {
        method: 'POST', headers: { ...authHeaders(), 'content-type': 'application/octet-stream' },
        body: file, cache: 'no-store', redirect: 'error',
      });
      return parseResponse<{ id: string }>(res);
    },

    async downloadFile(id: string): Promise<RemoteClientResult<Blob>> {
      const res = await fetchFn(`${hostUrl}/remote/files`, {
        headers: { ...authHeaders(), 'x-stasiun-file-id': id }, cache: 'no-store', redirect: 'error',
      });
      if (!res.ok) return parseResponse<Blob>(res);
      return { ok: true, status: res.status, data: await res.blob() };
    },

    getCredentials(): RemoteClientCredentials {
      return {
        hostUrl,
        ...(hostId ? { hostId } : {}),
        ...(hostName ? { hostName } : {}),
        ...(deviceId ? { deviceId } : {}),
        ...(deviceToken ? { deviceToken } : {}),
        ...(sessionToken ? { sessionToken } : {}),
      };
    },

    getTracker: () => tracker,

    async checkHealth(): Promise<RemoteClientResult<{ enabled: boolean; requiresPairing: boolean; service?: string; hostId?: string; hostName?: string }>> {
      const res = await fetchFn(`${hostUrl}/remote/health`, { method: 'GET' });
      return parseResponse(res);
    },

    async requestPairing(qr: ParsedPairingInput, deviceName: string): Promise<RemoteClientResult<{ challengeId: string; expiresAt: number }>> {
      if (qr.expiresAt && Date.now() > qr.expiresAt) {
        return { ok: false, status: 410, code: 'PAIRING_EXPIRED', message: 'Kode QR pairing sudah kedaluwarsa.' };
      }
      const res = await fetchFn(`${hostUrl}/remote/pair/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: qr.token, deviceName: deviceName.trim().slice(0, 80) || 'Perangkat Remote' }),
      });
      return parseResponse(res);
    },

    async claimPairing(challengeId: string, pairingToken: string): Promise<RemoteClientResult<{ deviceId: string; deviceToken: string; hostId?: string; hostName?: string }>> {
      const res = await fetchFn(`${hostUrl}/remote/pair/claim?challengeId=${encodeURIComponent(challengeId)}`, {
        method: 'GET',
        headers: { 'x-stasiun-pairing-token': pairingToken },
      });
      const result = await parseResponse<{ deviceId: string; deviceToken: string; hostId?: string; hostName?: string }>(res);
      if (result.ok && result.data?.deviceToken && result.data?.deviceId) {
        deviceId = result.data.deviceId;
        deviceToken = result.data.deviceToken;
        if (result.data.hostId) hostId = result.data.hostId;
        if (result.data.hostName) hostName = result.data.hostName;
        sessionToken = undefined;
        notifyCreds();
      }
      return result;
    },

    async authenticateWithPin(pin: string): Promise<RemoteClientResult<{ deviceId: string; sessionToken: string }>> {
      if (!deviceToken) {
        return { ok: false, status: 401, code: 'UNPAIRED', message: 'Pasangkan perangkat terlebih dahulu sebelum memasukkan PIN.' };
      }
      const res = await fetchFn(`${hostUrl}/remote/auth/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(false) },
        body: JSON.stringify({ pin }),
      });
      const result = await parseResponse<{ deviceId: string; sessionToken: string }>(res);
      if (result.ok && result.data?.sessionToken) {
        sessionToken = result.data.sessionToken;
        notifyCreds();
      } else if (result.status === 401 || result.status === 423) {
        sessionToken = undefined;
        notifyCreds();
      }
      return result;
    },

    async logout(): Promise<RemoteClientResult<Record<string, unknown>>> {
      this.disconnectWebSocket();
      const res = await fetchFn(`${hostUrl}/remote/auth/logout`, {
        method: 'POST',
        headers: authHeaders(true),
      });
      sessionToken = undefined;
      notifyCreds();
      return parseResponse(res);
    },

    async fetchWorkspace(): Promise<RemoteClientResult<{ host: { id: string; name: string }; workspace: HostWorkspaceSnapshot }>> {
      const res = await fetchFn(`${hostUrl}/remote/workspace`, {
        method: 'GET',
        headers: authHeaders(true),
      });
      return parseResponse(res);
    },

    async fetchConversation<T = unknown>(conversationId: string): Promise<RemoteClientResult<{ conversation: T }>> {
      const res = await fetchFn(`${hostUrl}/remote/conversations/${encodeURIComponent(conversationId)}`, {
        method: 'GET',
        headers: authHeaders(true),
      });
      return parseResponse(res);
    },

    /** Load missed events from the host's sequence cursor without duplicating messages. */
    async fetchEventsSince(turnId: string): Promise<RemoteClientResult<{ events: ReconnectEvent[] }>> {
      const fromSeq = tracker.nextFromSeq(turnId);
      const res = await fetchFn(`${hostUrl}/remote/events?turnId=${encodeURIComponent(turnId)}&fromSeq=${fromSeq}`, {
        method: 'GET',
        headers: authHeaders(true),
      });
      const result = await parseResponse<{ events: ReconnectEvent[] }>(res);
      if (result.ok && Array.isArray(result.data?.events)) {
        const fresh = result.data.events.filter(event => isReconnectEvent(event) && tracker.accept(event));
        return { ...result, data: { events: fresh } };
      }
      return result;
    },

    async sendCommand(command: HostCommand): Promise<RemoteClientResult<Record<string, unknown>>> {
      const res = await fetchFn(`${hostUrl}/remote/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders(true) },
        body: JSON.stringify(command),
      });
      return parseResponse(res);
    },

    async requestWsTicket(): Promise<RemoteClientResult<{ ticket: string; expiresAt: number }>> {
      const res = await fetchFn(`${hostUrl}/remote/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(true),
      });
      return parseResponse(res);
    },

    /** Open an authenticated WebSocket stream and deduplicate any turn events received. */
    connectWebSocket(hooks: RemoteWebSocketHooks): RemoteClientSocket {
      this.disconnectWebSocket();
      const wsOrigin = hostUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
      const wsUrl = `${wsOrigin}/remote/ws`;
      const headers = authHeaders(true);
      const socket: RemoteClientSocket = hooks.createSocket
        ? hooks.createSocket(wsUrl, headers)
        : (new (WebSocket as unknown as new (url: string, options?: unknown) => RemoteClientSocket)(
          wsUrl,
          { headers },
        ));
      activeSocket = socket;

      socket.addEventListener('open', () => hooks.onOpen?.());
      socket.addEventListener('message', (event) => {
        const raw = isRecord(event) && typeof event.data === 'string' ? event.data : '';
        if (!raw) return;
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isRecord(parsed) && parsed.type === 'heartbeat') {
            hooks.onHeartbeat?.();
            return;
          }
          if (isReconnectEvent(parsed)) {
            if (!tracker.accept(parsed)) return;
          }
          hooks.onEvent(parsed);
        } catch {
          hooks.onError?.(new Error('Pesan WebSocket dari host tidak valid.'));
        }
      });
      socket.addEventListener('close', (event) => {
        if (activeSocket === socket) activeSocket = null;
        const code = isRecord(event) && typeof event.code === 'number' ? event.code : 1000;
        const reason = isRecord(event) && typeof event.reason === 'string' ? event.reason : '';
        hooks.onClose?.(code, reason);
      });
      socket.addEventListener('error', () => {
        hooks.onError?.(new Error('Koneksi WebSocket ke host terputus.'));
      });
      return socket;
    },

    /** Browser-compatible WebSocket connect using a single-use ticket subprotocol (no URL secrets). */
    async connectBrowserWebSocket(hooks: Omit<RemoteWebSocketHooks, 'createSocket'> & {
      /** Checked after the ticket arrives, so an abandoned attempt cannot replace a newer socket. */
      shouldOpen?: () => boolean;
    }): Promise<RemoteClientResult<{ socket: RemoteClientSocket }>> {
      const ticketRes = await this.requestWsTicket();
      if (!ticketRes.ok || !ticketRes.data?.ticket) {
        return {
          ok: false,
          status: ticketRes.status,
          ...(ticketRes.code ? { code: ticketRes.code } : {}),
          message: ticketRes.message ?? 'Gagal membuat tiket WebSocket.',
        };
      }
      if (hooks.shouldOpen && !hooks.shouldOpen()) {
        return { ok: false, status: 0, code: 'SUPERSEDED', message: 'Percobaan koneksi dibatalkan.' };
      }
      const ticket = ticketRes.data.ticket;
      const socket = this.connectWebSocket({
        ...hooks,
        createSocket: (wsUrl) => new WebSocket(wsUrl, ['stasiunai.v1', `stasiunai-ticket.${ticket}`]) as unknown as RemoteClientSocket,
      });
      return { ok: true, status: 200, data: { socket } };
    },

    disconnectWebSocket(): void {
      if (!activeSocket) return;
      const socket = activeSocket;
      activeSocket = null;
      try { socket.close(1000, 'Koneksi ditutup.'); } catch { /* ignore */ }
    },
  };
}
