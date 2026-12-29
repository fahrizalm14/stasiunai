// Authenticated loopback-only Remote HTTP/WebSocket gateway.
// Security boundaries (issue #258):
// - Binds strictly to 127.0.0.1 (never publishes dev/bridge.ts or runs Tailscale Funnel automatically).
// - Every data, command, event, WebSocket, and PIN endpoint rejects unauthenticated/unpaired callers.
// - Disconnecting or revoking a device immediately closes all of its active WebSocket connections.
import { createRemoteFileStore, MAX_REMOTE_FILE_BYTES, readRemoteFile, RemoteUploadTimeout } from './files.js';
import { randomToken, timingSafeEqual } from './crypto.js';
import type { HostCommand, HostWorkspaceSnapshot } from './host-manager.js';
import type { ReconnectEvent } from './background-service.js';
import type { createRemotePairingService } from './pairing.js';

export type RemotePairingService = ReturnType<typeof createRemotePairingService>;

export interface RemoteSocket {
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

export interface RemoteGatewayOptions {
  pairing: RemotePairingService;
  isEnabled: () => boolean;
  getHostInfo: () => { id: string; name: string };
  getWorkspace: () => HostWorkspaceSnapshot;
  getEventsSince?: (turnId: string, fromSeq: number) => ReconnectEvent[];
  onCommand?: (deviceId: string, command: HostCommand) => Promise<void> | void;
  onPairingRequested?: (info: { challengeId: string; pairingToken: string; deviceName: string }) => void;
  allowedOrigins?: readonly string[];
  now?: () => number;
  rateLimits?: {
    pairRequestPerMin?: number;
    pairClaimPerMin?: number;
    pinPerMin?: number;
    wsTicketPerMin?: number;
  };
}

const MAX_JSON_BODY = 64 * 1024;
const DEFAULT_HOST = '127.0.0.1';
const APPROVED_TOKEN_TTL_MS = 5 * 60_000;
const WS_TICKET_TTL_MS = 30_000;
const RATE_WINDOW_MS = 60_000;
const WS_SUBPROTOCOL = 'stasiunai.v1';
const WS_TICKET_PREFIX = 'stasiunai-ticket.';
const FORBIDDEN_QUERY_PARAMS = ['token', 'deviceToken', 'sessionToken', 'pairingToken', 'pin', 'ticket'] as const;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (!text || text.length > MAX_JSON_BODY) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function authHeaders(request: Request): { deviceToken?: string; sessionToken?: string } {
  const deviceToken = request.headers.get('x-stasiun-device-token')?.trim() || undefined;
  const sessionToken = request.headers.get('x-stasiun-session-token')?.trim() || undefined;
  return {
    ...(deviceToken ? { deviceToken } : {}),
    ...(sessionToken ? { sessionToken } : {}),
  };
}

function isHostCommand(value: unknown): value is HostCommand {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const obj = value as { type?: unknown; payload?: unknown };
  const validType = obj.type === 'send_message'
    || obj.type === 'stop_turn'
    || obj.type === 'approve'
    || obj.type === 'deny'
    || obj.type === 'update_settings'
    || obj.type === 'open_conversation'
    || obj.type === 'new_chat'
    || obj.type === 'set_model'
    || obj.type === 'queue_action'
    || obj.type === 'set_permission' || obj.type === 'refresh_quota' || obj.type === 'retry_message'
    || obj.type === 'rename_chat' || obj.type === 'pin_chat' || obj.type === 'archive_chat'
    || obj.type === 'open_artifact' || obj.type === 'browser_snapshot';
  const validPayload = typeof obj.payload === 'object' && obj.payload !== null && !Array.isArray(obj.payload);
  return validType && validPayload;
}

function hasForbiddenQueryAuth(url: URL): boolean {
  for (const key of FORBIDDEN_QUERY_PARAMS) {
    if (url.searchParams.has(key)) return true;
  }
  return false;
}

function isAllowedOrigin(request: Request, requestUrl: URL, allowedOrigins?: readonly string[]): boolean {
  const origin = request.headers.get('origin')?.trim();
  if (!origin) return true;
  if (origin === 'tauri://localhost' || origin === 'http://tauri.localhost' || origin === 'https://tauri.localhost') {
    return true;
  }
  if (allowedOrigins?.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.origin === requestUrl.origin) return true;
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    if (parsed.protocol === 'http:' && isLoopback) return true;
    return false;
  } catch {
    return false;
  }
}

function clientRateKey(request: Request, bucket: string): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = request.headers.get('x-real-ip')?.trim();
  return `${bucket}:${realIp || forwarded || 'local'}`;
}

function parseWsProtocols(request: Request): { hasBaseProtocol: boolean; ticket: string | null } {
  const raw = request.headers.get('sec-websocket-protocol') ?? '';
  let hasBaseProtocol = false;
  let ticket: string | null = null;
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token === WS_SUBPROTOCOL) hasBaseProtocol = true;
    else if (token.startsWith(WS_TICKET_PREFIX)) {
      const candidate = token.slice(WS_TICKET_PREFIX.length).trim();
      if (candidate.length >= 16) ticket = candidate;
    }
  }
  return { hasBaseProtocol, ticket };
}

export function createRemoteGateway(options: RemoteGatewayOptions) {
  const nowFn = options.now ?? Date.now;
  const socketsByDevice = new Map<string, Set<RemoteSocket>>();
  const approvedTokens = new Map<string, { token: string; deviceId: string; deviceToken: string; expiresAt: number }>();
  const wsTickets = new Map<string, { deviceId: string; expiresAt: number }>();
  const files = createRemoteFileStore(nowFn);
  let activeUploads = 0;
  const rateBuckets = new Map<string, number[]>();

  function sweepEphemeral(now = nowFn()): void {
    for (const [id, entry] of approvedTokens) {
      if (now > entry.expiresAt) approvedTokens.delete(id);
    }
    for (const [ticket, entry] of wsTickets) {
      if (now > entry.expiresAt) wsTickets.delete(ticket);
    }
    for (const [key, hits] of rateBuckets) {
      const fresh = hits.filter(ts => now - ts < RATE_WINDOW_MS);
      if (fresh.length) rateBuckets.set(key, fresh);
      else rateBuckets.delete(key);
    }
  }

  function allowRate(request: Request, bucket: string, maxRequests: number): boolean {
    const now = nowFn();
    sweepEphemeral(now);
    const key = clientRateKey(request, bucket);
    const hits = rateBuckets.get(key) ?? [];
    if (hits.length >= maxRequests) return false;
    hits.push(now);
    rateBuckets.set(key, hits);
    return true;
  }

  function trackSocket(deviceId: string, socket: RemoteSocket): void {
    let set = socketsByDevice.get(deviceId);
    if (!set) {
      set = new Set<RemoteSocket>();
      socketsByDevice.set(deviceId, set);
    }
    set.add(socket);
  }

  function untrackSocket(deviceId: string, socket: RemoteSocket): void {
    const set = socketsByDevice.get(deviceId);
    if (!set) return;
    set.delete(socket);
    if (!set.size) socketsByDevice.delete(deviceId);
  }

  /** Immediately close every live WebSocket for the given devices. */
  function terminateDevices(deviceIds: readonly string[], reason = 'Akses diakhiri dari host lokal.'): void {
    files.removeDevices(deviceIds);
    for (const id of deviceIds) {
      const set = socketsByDevice.get(id);
      if (!set) continue;
      socketsByDevice.delete(id);
      for (const socket of set) {
        try { socket.close(4001, reason); } catch { /* socket may already be closed */ }
      }
    }
  }

  /** Close every active remote WebSocket (for example when Remote is switched off). */
  function terminateAll(reason = 'Remote dimatikan di host lokal.'): void {
    files.clear();
    terminateDevices([...socketsByDevice.keys()], reason);
  }

  /** Close live sockets for any device that is no longer authorized after a state reload. */
  function pruneUnauthorizedSockets(reason = 'Akses perangkat telah berubah di host lokal.'): void {
    const allowed = new Set(
      options.pairing.listDevices()
        .filter(device => device.connected && !device.locked && !device.revoked)
        .map(device => device.id),
    );
    files.sweep(allowed);
    const stale = [...socketsByDevice.keys()].filter(id => !allowed.has(id));
    if (stale.length) terminateDevices(stale, reason);
  }

  /** Stash the one-time device token produced by local approval so the device can claim it once. */
  function publishApprovedPairing(challengeId: string, pairingToken: string, deviceId: string, deviceToken: string): void {
    const now = nowFn();
    sweepEphemeral(now);
    approvedTokens.set(challengeId, {
      token: pairingToken,
      deviceId,
      deviceToken,
      expiresAt: now + APPROVED_TOKEN_TTL_MS,
    });
  }

  /** Broadcast an event to all currently authenticated remote sockets. */
  function broadcast(event: unknown): void {
    if (!options.isEnabled()) return;
    const payload = JSON.stringify(event);
    for (const set of socketsByDevice.values()) {
      for (const socket of set) {
        try { socket.send(payload); } catch { /* ignore dead socket */ }
      }
    }
  }

  async function requireAuth(request: Request): Promise<{ ok: true; deviceId: string } | { ok: false; response: Response }> {
    if (!options.isEnabled()) {
      return { ok: false, response: json(503, { ok: false, code: 'REMOTE_DISABLED', message: 'Akses Remote sedang dimatikan.' }) };
    }
    const auth = await options.pairing.authorizeRequest(authHeaders(request));
    if (!auth.ok || !auth.deviceId) {
      return {
        ok: false,
        response: json(auth.status, { ok: false, code: auth.code ?? 'UNPAIRED', message: auth.message ?? 'Akses ditolak.' }),
      };
    }
    return { ok: true, deviceId: auth.deviceId };
  }

  /** Pure Fetch-API handler so unit tests can exercise every route without opening a port. */
  async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (method === 'GET' && pathname === '/remote/health') {
      return json(200, {
        ok: true,
        service: 'stasiunai-remote',
        enabled: options.isEnabled(),
        requiresPairing: true,
      });
    }

    if (!isAllowedOrigin(request, url, options.allowedOrigins)) {
      return json(403, { ok: false, code: 'ORIGIN_DENIED', message: 'Asal permintaan tidak diizinkan.' });
    }

    if (hasForbiddenQueryAuth(url)) {
      return json(400, { ok: false, code: 'TOKEN_IN_URL', message: 'Token atau PIN tidak boleh dikirim melalui URL.' });
    }

    if (!options.isEnabled()) {
      return json(503, { ok: false, code: 'REMOTE_DISABLED', message: 'Akses Remote sedang dimatikan.' });
    }

    // Step 1: submit one-time QR pairing request for explicit local approval.
    if (method === 'POST' && pathname === '/remote/pair/request') {
      if (!allowRate(request, 'pair-request', options.rateLimits?.pairRequestPerMin ?? 15)) {
        return json(429, { ok: false, code: 'RATE_LIMITED', message: 'Terlalu banyak percobaan pairing. Tunggu sebentar.' });
      }
      const body = await readJsonBody(request);
      if (!body || typeof body.token !== 'string' || typeof body.deviceName !== 'string') {
        return json(400, { ok: false, code: 'INVALID_BODY', message: 'Permintaan pairing tidak valid.' });
      }
      const res = options.pairing.requestPairing(body.token, body.deviceName);
      if (res.ok && res.challengeId) {
        options.onPairingRequested?.({
          challengeId: res.challengeId,
          pairingToken: body.token,
          deviceName: body.deviceName,
        });
      }
      return json(res.status, res);
    }

    // Step 2: paired device claims its one-time device token using challengeId + matching pairing token.
    if (method === 'GET' && pathname === '/remote/pair/claim') {
      if (!allowRate(request, 'pair-claim', options.rateLimits?.pairClaimPerMin ?? 60)) {
        return json(429, { ok: false, code: 'RATE_LIMITED', message: 'Terlalu banyak permintaan. Tunggu sebentar.' });
      }
      sweepEphemeral();
      const challengeId = url.searchParams.get('challengeId') ?? '';
      const pairingToken = request.headers.get('x-stasiun-pairing-token')?.trim() ?? '';
      if (!challengeId || !pairingToken) {
        return json(401, { ok: false, code: 'UNPAIRED', message: 'Token pairing diperlukan.' });
      }
      const approved = approvedTokens.get(challengeId);
      if (!approved) {
        return json(202, { ok: false, pending: true });
      }
      if (!timingSafeEqual(approved.token, pairingToken)) {
        return json(401, { ok: false, code: 'UNPAIRED', message: 'Token pairing tidak cocok.' });
      }
      approvedTokens.delete(challengeId);
      return json(200, { ok: true, deviceId: approved.deviceId, deviceToken: approved.deviceToken });
    }

    // Step 3: paired device enters the host's 6-digit PIN. URL alone without X-Stasiun-Device-Token is rejected.
    if (method === 'POST' && pathname === '/remote/auth/pin') {
      if (!allowRate(request, 'auth-pin', options.rateLimits?.pinPerMin ?? 10)) {
        return json(429, { ok: false, code: 'RATE_LIMITED', message: 'Terlalu banyak percobaan PIN. Tunggu sebentar.' });
      }
      const { deviceToken } = authHeaders(request);
      if (!deviceToken) {
        return json(401, { ok: false, code: 'UNPAIRED', message: 'Pairing perangkat diperlukan sebelum memasukkan PIN.' });
      }
      const body = await readJsonBody(request);
      const pin = body && typeof body.pin === 'string' ? body.pin : '';
      const res = await options.pairing.authenticateWithPin(deviceToken, pin);
      return json(res.status, res);
    }

    // Short-lived single-use WebSocket ticket for browser/mobile clients (which cannot set custom WS headers).
    if (method === 'POST' && pathname === '/remote/ws-ticket') {
      if (!allowRate(request, 'ws-ticket', options.rateLimits?.wsTicketPerMin ?? 30)) {
        return json(429, { ok: false, code: 'RATE_LIMITED', message: 'Terlalu banyak permintaan tiket WebSocket.' });
      }
      const check = await requireAuth(request);
      if (!check.ok) return check.response;
      const now = nowFn();
      sweepEphemeral(now);
      const ticket = randomToken(24);
      const expiresAt = now + WS_TICKET_TTL_MS;
      wsTickets.set(ticket, { deviceId: check.deviceId, expiresAt });
      return json(200, { ok: true, ticket, expiresAt });
    }

    // Disconnect current device session (keeps pairing intact and leaves running agents untouched).
    if (method === 'POST' && pathname === '/remote/auth/logout') {
      const check = await requireAuth(request);
      if (!check.ok) return check.response;
      await options.pairing.disconnectDevice(check.deviceId);
      terminateDevices([check.deviceId], 'Perangkat terputus.');
      return json(200, { ok: true });
    }

    if (method === 'GET' && pathname === '/remote/workspace') {
      const check = await requireAuth(request);
      if (!check.ok) return check.response;
      return json(200, {
        ok: true,
        host: options.getHostInfo(),
        workspace: options.getWorkspace(),
      });
    }

    if (method === 'GET' && pathname === '/remote/events') {
      const check = await requireAuth(request);
      if (!check.ok) return check.response;
      const turnId = url.searchParams.get('turnId') ?? '';
      const fromSeqRaw = Number(url.searchParams.get('fromSeq') ?? '0');
      const fromSeq = Number.isSafeInteger(fromSeqRaw) && fromSeqRaw >= 0 ? fromSeqRaw : 0;
      const events = turnId && options.getEventsSince ? options.getEventsSince(turnId, fromSeq) : [];
      return json(200, { ok: true, turnId, fromSeq, events });
    }

    if (pathname === '/remote/files') {
      if (method !== 'POST' && method !== 'GET') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
      const check = await requireAuth(request);
      if (!check.ok) return check.response;
      if (method === 'GET') {
        const bytes = files.take(check.deviceId, request.headers.get('x-stasiun-file-id') ?? '', 'download');
        if (!bytes) return json(404, { ok: false, code: 'FILE_NOT_FOUND', message: 'File tidak tersedia atau sudah kedaluwarsa.' });
        return new Response(bytes, { headers: {
          'content-type': 'application/octet-stream', 'content-disposition': 'attachment',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        } });
      }
      if (activeUploads >= 4) return json(429, { ok: false, code: 'FILE_BUSY' });
      if (Number(request.headers.get('content-length')) > MAX_REMOTE_FILE_BYTES) {
        return json(413, { ok: false, code: 'FILE_TOO_LARGE' });
      }
      activeUploads++;
      try {
        const bytes = await readRemoteFile(request.body);
        if (!bytes) return json(413, { ok: false, code: 'FILE_TOO_LARGE' });
        const current = await requireAuth(request);
        if (!current.ok) return current.response;
        const id = randomToken(16);
        return files.put(current.deviceId, id, 'upload', bytes)
          ? json(200, { ok: true, id })
          : json(429, { ok: false, code: 'FILE_BUSY' });
      } catch (error) {
        if (error instanceof RemoteUploadTimeout) return json(408, { ok: false, code: 'UPLOAD_TIMEOUT' });
        return json(413, { ok: false, code: 'FILE_TOO_LARGE' });
      } finally {
        activeUploads--;
      }
    }

    if (method === 'POST' && pathname === '/remote/command') {
      const check = await requireAuth(request);
      if (!check.ok) return check.response;
      const body = await readJsonBody(request);
      if (!isHostCommand(body)) {
        return json(400, { ok: false, code: 'INVALID_COMMAND', message: 'Perintah tidak valid.' });
      }
      await options.onCommand?.(check.deviceId, body);
      return json(200, { ok: true });
    }

    // Default deny: unknown routes never leak state or serve unauthenticated content.
    return json(404, { ok: false, code: 'NOT_FOUND', message: 'Endpoint tidak ditemukan.' });
  }

  /** Authorize a WebSocket upgrade via single-use ticket subprotocol (browsers) or auth headers. */
  async function authorizeWebSocket(request: Request): Promise<{ ok: true; deviceId: string; protocol?: string } | { ok: false; response: Response }> {
    const url = new URL(request.url);
    if (!isAllowedOrigin(request, url, options.allowedOrigins)) {
      return { ok: false, response: json(403, { ok: false, code: 'ORIGIN_DENIED', message: 'Asal koneksi tidak diizinkan.' }) };
    }
    if (hasForbiddenQueryAuth(url)) {
      return { ok: false, response: json(400, { ok: false, code: 'TOKEN_IN_URL', message: 'Token tidak boleh dikirim melalui URL.' }) };
    }
    if (!options.isEnabled()) {
      return { ok: false, response: json(503, { ok: false, code: 'REMOTE_DISABLED', message: 'Akses Remote sedang dimatikan.' }) };
    }
    const { hasBaseProtocol, ticket } = parseWsProtocols(request);
    if (ticket) {
      const now = nowFn();
      sweepEphemeral(now);
      const entry = wsTickets.get(ticket);
      wsTickets.delete(ticket);
      if (!entry || now > entry.expiresAt) {
        return { ok: false, response: json(401, { ok: false, code: 'SESSION_REQUIRED', message: 'Tiket WebSocket tidak valid atau kedaluwarsa.' }) };
      }
      const device = options.pairing.listDevices().find(item => item.id === entry.deviceId);
      if (!device || device.revoked || device.locked || !device.connected) {
        return { ok: false, response: json(401, { ok: false, code: 'SESSION_REQUIRED', message: 'Sesi perangkat tidak lagi aktif.' }) };
      }
      return { ok: true, deviceId: entry.deviceId, ...(hasBaseProtocol ? { protocol: WS_SUBPROTOCOL } : {}) };
    }
    return requireAuth(request);
  }

  function startServer(port = 0): { port: number; hostname: string; stop: () => void } {
    interface WsData { deviceId: string; socket: RemoteSocket }
    const server = Bun.serve<WsData>({
      hostname: DEFAULT_HOST,
      port,
      async fetch(request, srv) {
        const url = new URL(request.url);
        if (url.pathname === '/remote/ws') {
          const auth = await authorizeWebSocket(request);
          if (!auth.ok) return auth.response;
          const noopSocket: RemoteSocket = { send: () => {}, close: () => {} };
          const upgraded = srv.upgrade(request, {
            data: { deviceId: auth.deviceId, socket: noopSocket },
            ...(auth.protocol ? { headers: { 'sec-websocket-protocol': auth.protocol } } : {}),
          });
          if (upgraded) return undefined as unknown as Response;
          return json(400, { ok: false, code: 'WS_UPGRADE_FAILED', message: 'Gagal membuka WebSocket.' });
        }
        return handleRequest(request);
      },
      websocket: {
        open(ws) {
          const wrapper: RemoteSocket = {
            send: (data: string) => { ws.send(data); },
            close: (code?: number, reason?: string) => { ws.close(code, reason); },
          };
          ws.data.socket = wrapper;
          trackSocket(ws.data.deviceId, wrapper);
        },
        message(ws, message) {
          if (!options.isEnabled()) {
            ws.close(4001, 'Remote dimatikan.');
            return;
          }
          void (async () => {
            try {
              const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
              const parsed: unknown = JSON.parse(raw);
              if (!isHostCommand(parsed)) {
                ws.send(JSON.stringify({ ok: false, code: 'INVALID_COMMAND' }));
                return;
              }
              await options.onCommand?.(ws.data.deviceId, parsed);
              ws.send(JSON.stringify({ ok: true, type: 'ack' }));
            } catch {
              ws.send(JSON.stringify({ ok: false, code: 'INVALID_COMMAND' }));
            }
          })();
        },
        close(ws) {
          untrackSocket(ws.data.deviceId, ws.data.socket);
        },
      },
    });
    return {
      port: server.port ?? port,
      hostname: DEFAULT_HOST,
      stop: () => {
        terminateAll('Server Remote dihentikan.');
        void server.stop(true);
      },
    };
  }

  return {
    handleRequest,
    publishFile(device: string, id: string, bytes: Uint8Array<ArrayBuffer>) {
      const available = options.isEnabled() && options.pairing.listDevices().some(item => item.id === device && item.connected && !item.revoked && !item.locked);
      return available && files.put(device, id, 'download', bytes);
    },
    takeUpload: (device: string, id: string) => files.take(device, id, 'upload'),
    authorizeWebSocket,
    trackSocket,
    untrackSocket,
    terminateDevices,
    terminateAll,
    pruneUnauthorizedSockets,
    publishApprovedPairing,
    broadcast,
    startServer,
    activeSocketCount: () => {
      let total = 0;
      for (const set of socketsByDevice.values()) total += set.size;
      return total;
    },
    ephemeralCounts: () => ({
      approvedTokens: approvedTokens.size,
      wsTickets: wsTickets.size,
    }),
  };
}
