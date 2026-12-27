// Authenticated loopback-only Remote HTTP/WebSocket gateway.
// Security boundaries (issue #258):
// - Binds strictly to 127.0.0.1 (never publishes dev/bridge.ts or runs Tailscale Funnel automatically).
// - Every data, command, event, WebSocket, and PIN endpoint rejects unauthenticated/unpaired callers.
// - Disconnecting or revoking a device immediately closes all of its active WebSocket connections.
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
  onPairingRequested?: () => void;
}

const MAX_JSON_BODY = 64 * 1024;
const DEFAULT_HOST = '127.0.0.1';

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
    || obj.type === 'update_settings';
  const validPayload = typeof obj.payload === 'object' && obj.payload !== null && !Array.isArray(obj.payload);
  return validType && validPayload;
}

export function createRemoteGateway(options: RemoteGatewayOptions) {
  const socketsByDevice = new Map<string, Set<RemoteSocket>>();
  const approvedTokens = new Map<string, { token: string; deviceId: string; deviceToken: string }>();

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
    terminateDevices([...socketsByDevice.keys()], reason);
  }

  /** Stash the one-time device token produced by local approval so the device can claim it once. */
  function publishApprovedPairing(challengeId: string, pairingToken: string, deviceId: string, deviceToken: string): void {
    approvedTokens.set(challengeId, { token: pairingToken, deviceId, deviceToken });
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

    if (!options.isEnabled()) {
      return json(503, { ok: false, code: 'REMOTE_DISABLED', message: 'Akses Remote sedang dimatikan.' });
    }

    // Step 1: submit one-time QR pairing request for explicit local approval.
    if (method === 'POST' && pathname === '/remote/pair/request') {
      const body = await readJsonBody(request);
      if (!body || typeof body.token !== 'string' || typeof body.deviceName !== 'string') {
        return json(400, { ok: false, code: 'INVALID_BODY', message: 'Permintaan pairing tidak valid.' });
      }
      const res = options.pairing.requestPairing(body.token, body.deviceName);
      if (res.ok) options.onPairingRequested?.();
      return json(res.status, res);
    }

    // Step 2: paired device claims its one-time device token using challengeId + matching pairing token.
    if (method === 'GET' && pathname === '/remote/pair/claim') {
      const challengeId = url.searchParams.get('challengeId') ?? '';
      const pairingToken = request.headers.get('x-stasiun-pairing-token')?.trim() ?? '';
      if (!challengeId || !pairingToken) {
        return json(401, { ok: false, code: 'UNPAIRED', message: 'Token pairing diperlukan.' });
      }
      const approved = approvedTokens.get(challengeId);
      if (!approved) {
        return json(202, { ok: false, pending: true });
      }
      if (approved.token !== pairingToken) {
        return json(401, { ok: false, code: 'UNPAIRED', message: 'Token pairing tidak cocok.' });
      }
      approvedTokens.delete(challengeId);
      return json(200, { ok: true, deviceId: approved.deviceId, deviceToken: approved.deviceToken });
    }

    // Step 3: paired device enters the host's 6-digit PIN. URL alone without X-Stasiun-Device-Token is rejected.
    if (method === 'POST' && pathname === '/remote/auth/pin') {
      const { deviceToken } = authHeaders(request);
      if (!deviceToken) {
        return json(401, { ok: false, code: 'UNPAIRED', message: 'Pairing perangkat diperlukan sebelum memasukkan PIN.' });
      }
      const body = await readJsonBody(request);
      const pin = body && typeof body.pin === 'string' ? body.pin : '';
      const res = await options.pairing.authenticateWithPin(deviceToken, pin);
      return json(res.status, res);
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

  /** Authorize a WebSocket upgrade request before accepting the connection. */
  async function authorizeWebSocket(request: Request): Promise<{ ok: true; deviceId: string } | { ok: false; response: Response }> {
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
    authorizeWebSocket,
    trackSocket,
    untrackSocket,
    terminateDevices,
    terminateAll,
    publishApprovedPairing,
    broadcast,
    startServer,
    activeSocketCount: () => {
      let total = 0;
      for (const set of socketsByDevice.values()) total += set.size;
      return total;
    },
  };
}
