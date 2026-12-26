import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import type { Server, ServerWebSocket, ServeOptions } from 'bun';
import { buildApp, distRoot } from './build.js';
import { createSessionHost } from './bridge-sessions.js';
import type { KillSignal, OutputChannel, Platform, ProcessHandle, PtyHandle, PtyOptions, RunOptions, SpawnOptions } from '../src/platform/contract.js';
import { collectProcess, createNodePlatform } from '../src/platform/node.js';

type HandleEntry = { kind: 'proc'; handle: ProcessHandle } | { kind: 'pty'; handle: PtyHandle };
type RpcHandler = (id: number, ...args: unknown[]) => unknown;
type SessionHost = ReturnType<typeof createSessionHost>;

interface SocketData {
  handles: Map<number, HandleEntry>;
  active: Set<() => unknown>;
  detachSessions: Set<() => void>;
  seen: Set<number>;
  calls: Record<string, RpcHandler> | null;
}

type BridgeSocket = ServerWebSocket<SocketData>;
type BridgeServeOptions = ServeOptions<SocketData>;
type BridgeServe = (options: BridgeServeOptions) => Server<SocketData>;

const blockedName = /^(?:\.|auth\.json$|oauth_creds\.json$)/i;

function send(socket: BridgeSocket, message: unknown) {
  if (socket.readyState === 1) socket.send(JSON.stringify(message));
}

function sendError(socket: BridgeSocket, id: number, error: unknown) {
  const err = error && typeof error === 'object' ? error as { message?: unknown; code?: unknown } : null;
  const message = typeof err?.message === 'string' ? err.message : String(error);
  const code = typeof err?.code === 'string' ? err.code : undefined;
  send(socket, { id, error: { message, code } });
}

function rpcError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function trackProcess(socket: BridgeSocket, platform: Platform, cmd: string, args: string[], opts?: SpawnOptions) {
  const handle = platform.proc.spawn(cmd, args, opts);
  const dispose = () => handle.kill('SIGKILL');
  socket.data.active.add(dispose);
  handle.onExit(() => socket.data.active.delete(dispose));
  handle.onError(() => socket.data.active.delete(dispose));
  return handle;
}

function methods(socket: BridgeSocket, platform: Platform, sessions: SessionHost): Record<string, RpcHandler> {
  const { handles, active } = socket.data;

  function watchProcess(id: number, cmd: string, args: string[], opts?: SpawnOptions) {
    const handle = trackProcess(socket, platform, cmd, args, opts);
    handles.set(id, { kind: 'proc', handle });
    for (const channel of ['stdout', 'stderr'] as OutputChannel[]) {
      handle.onOutput(channel, chunk => send(socket, { handle: id, event: channel, args: [chunk] }));
    }
    handle.onExit((code, signal) => {
      handles.delete(id);
      send(socket, { handle: id, event: 'exit', args: [code, signal] });
    });
    handle.onError(error => {
      handles.delete(id);
      const code = (error as { code?: unknown }).code;
      send(socket, { handle: id, event: 'error', args: [{ message: error.message, code: typeof code === 'string' ? code : undefined }] });
    });
    return handle.pid;
  }

  function watchPty(id: number, opts?: PtyOptions) {
    const handle = platform.pty.spawn(opts);
    const dispose = () => handle.kill();
    active.add(dispose);
    handles.set(id, { kind: 'pty', handle });
    handle.onData(data => send(socket, { handle: id, event: 'data', args: [data] }));
    handle.onExit(exit => {
      active.delete(dispose);
      handles.delete(id);
      send(socket, { handle: id, event: 'exit', args: [exit] });
    });
  }

  function controlProc(method: 'write' | 'end' | 'kill', handleId: number, args: unknown[]) {
    const entry = handles.get(handleId);
    if (entry?.kind === 'proc') {
      if (method === 'write') return entry.handle.write(args[0] as string);
      if (method === 'end') return entry.handle.end();
      return entry.handle.kill(args[0] as KillSignal | undefined);
    }
    if (method !== 'kill' && method !== 'end') throw rpcError('ESRCH', 'Proses sudah berhenti.');
  }

  function controlPty(method: 'write' | 'resize' | 'kill', handleId: number, args: unknown[]) {
    const entry = handles.get(handleId);
    if (entry?.kind === 'pty') {
      if (method === 'write') return entry.handle.write(args[0] as string);
      if (method === 'resize') return entry.handle.resize(args[0] as number, args[1] as number);
      return entry.handle.kill();
    }
    if (method !== 'kill') throw rpcError('ESRCH', 'Proses sudah berhenti.');
  }

  // Persistent sessions outlive this socket: closing only detaches the listener, it never kills.
  const attached = new Map<number, { detach: () => void }>();
  function attachSession(callId: number, turnId: string, fromSeq: number) {
    attached.get(callId)?.detach();
    const info = sessions.attach(turnId, fromSeq, (event, args) => send(socket, { handle: callId, event, args }));
    attached.set(callId, info);
    socket.data.detachSessions.add(info.detach);
    return { ...(info.interactive ? { interactive: true } : {}), firstSeq: info.firstSeq, lastSeq: info.lastSeq, truncated: info.truncated };
  }

  return {
    'session.start': (_, ...args) => sessions.start(...(args as Parameters<SessionHost['start']>)),
    'session.attach': (callId, turnId, fromSeq) => attachSession(callId, turnId as string, fromSeq as number),
    'session.status': (_, id) => sessions.status(id as string),
    'session.list': () => sessions.list(),
    'session.write': (_, id, data) => sessions.write(id as string, data as string),
    'session.end': (_, id) => sessions.end(id as string),
    'session.kill': (_, id, signal) => sessions.kill(id as string, signal as KillSignal | undefined),
    accessState: () => platform.accessState(),
    requestAccess: () => platform.requestAccess(),
    'proc.spawn': (id, cmd, args, opts) => watchProcess(id, cmd as string, args as string[], opts as SpawnOptions | undefined),
    'proc.run': (_, cmd, args, opts) => collectProcess(
      (...spawnArgs) => trackProcess(socket, platform, ...spawnArgs),
      cmd as string,
      args as string[],
      opts as RunOptions | undefined,
    ),
    'proc.write': (_, id, ...args) => controlProc('write', id as number, args),
    'proc.end': (_, id, ...args) => controlProc('end', id as number, args),
    'proc.kill': (_, id, ...args) => controlProc('kill', id as number, args),
    'pty.spawn': (id, opts) => watchPty(id, opts as PtyOptions | undefined),
    'pty.write': (_, id, ...args) => controlPty('write', id as number, args),
    'pty.resize': (_, id, ...args) => controlPty('resize', id as number, args),
    'pty.kill': (_, id, ...args) => controlPty('kill', id as number, args),
    'fs.readText': (_, path) => platform.fs.readText(path as string),
    'fs.writeText': (_, path, data) => platform.fs.writeText(path as string, data as string),
    'fs.appendText': (_, path, data) => platform.fs.appendText(path as string, data as string),
    'fs.list': (_, path) => platform.fs.list(path as string),
    'fs.exists': (_, path) => platform.fs.exists(path as string),
    'fs.mkdirp': (_, path) => platform.fs.mkdirp(path as string),
    'fs.trash': (_, path) => platform.fs.trash(path as string),
    'fs.rename': (_, from, to) => platform.fs.rename(from as string, to as string),
    'fs.home': () => platform.fs.home(),
    'app.notify': (_, text) => platform.app.notify(text as string),
    'app.setBadge': (_, text) => platform.app.setBadge(text as string),
    'app.openPath': (_, path) => platform.app.openPath(path as string),
  };
}

async function onMessage(socket: BridgeSocket, raw: string | Buffer) {
  let request: unknown;
  try {
    request = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return;
  }
  const body = request && typeof request === 'object' ? request as { id?: unknown; method?: unknown; args?: unknown } : null;
  if (!body || typeof body.id !== 'number' || !Number.isSafeInteger(body.id) || !Array.isArray(body.args)) return;
  const { id, method, args } = body;
  const { calls, seen } = socket.data;
  if (!calls) return;
  if (seen.has(id)) {
    sendError(socket, id, rpcError('EINVAL', 'ID panggilan sudah digunakan.'));
    return;
  }
  seen.add(id);
  try {
    if (typeof method !== 'string' || !Object.hasOwn(calls, method)) {
      throw rpcError('ENOSYS', 'Metode bridge tidak tersedia.');
    }
    send(socket, { id, result: await calls[method](id, ...args) });
  } catch (error) {
    sendError(socket, id, error);
  } finally {
    seen.delete(id);
  }
}

async function staticFile(request: Request, root: string, pathname: string, sessionCookie: string | undefined) {
  const missing = () => new Response('File tidak tersedia.', { status: 404 });
  try {
    root = await realpath(root);
    const decoded = decodeURIComponent(pathname);
    if (decoded.split('/').some(part => blockedName.test(part))) return missing();
    const path = await realpath(resolve(root, '.' + (decoded === '/' ? '/index.html' : decoded)));
    const local = relative(root, path);
    if (isAbsolute(local) || local.split(sep).some(part => blockedName.test(part))) return missing();
    if (!(await stat(path)).isFile()) return missing();
    const file = Bun.file(path);
    return new Response(request.method === 'HEAD' ? null : file, {
      headers: {
        'Content-Type': file.type,
        'Content-Length': String(file.size),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        ...(sessionCookie && { 'Set-Cookie': sessionCookie }),
      },
    });
  } catch {
    return missing();
  }
}

function hasToken(value: string | null | undefined, token: string) {
  const provided = Buffer.from(value ?? '');
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function startBridge({
  port = 0,
  token = randomBytes(32).toString('hex'),
  root = distRoot,
  platform = createNodePlatform(),
  serve = (options: BridgeServeOptions) => Bun.serve<SocketData>(options),
}: {
  port?: number;
  token?: string;
  root?: string;
  platform?: Platform;
  serve?: BridgeServe;
} = {}) {
  const folder = resolve(root);
  const sessions = createSessionHost({ platform });
  if (!token) throw rpcError('EINVAL', 'Token bridge wajib diisi.');
  // Cookies are shared by ports on the same host. Keep RPC credentials out of them.
  const httpSession = randomBytes(32).toString('hex');
  const server = serve({
    hostname: '127.0.0.1',
    port,
    fetch(request, server) {
      const expectedHost = `127.0.0.1:${server.port}`;
      const forbidden = (message?: string) => new Response(message, {
        status: 403,
        headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
      });
      if (request.headers.get('host') !== expectedHost) return forbidden('Gunakan alamat bridge 127.0.0.1.');
      const url = new URL(request.url);
      const validToken = hasToken(url.searchParams.get('token'), token);
      if (url.pathname === '/ws') {
        const origin = request.headers.get('origin');
        if (!validToken || (origin && origin !== `http://${expectedHost}`)) return forbidden();
        const data: SocketData = { handles: new Map(), active: new Set(), detachSessions: new Set(), seen: new Set(), calls: null };
        if (server.upgrade(request, { data })) return;
        return new Response(null, { status: 426 });
      }
      const cookieName = `stasiunai_bridge_${server.port}`;
      const cookie = request.headers.get('cookie')?.split(/;\s*/)
        .find(value => value.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
      const authorized = url.searchParams.has('token') ? validToken : hasToken(cookie, httpSession);
      if (!authorized) return forbidden('Token bridge tidak valid. Buka URL lengkap dari terminal.');
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
      const sessionCookie = validToken && url.pathname === '/' && request.method === 'GET'
        ? `${cookieName}=${httpSession}; Path=/; HttpOnly; SameSite=Strict` : undefined;
      return staticFile(request, folder, url.pathname, sessionCookie);
    },
    websocket: {
      open(socket) { socket.data.calls = methods(socket, platform, sessions); },
      message: onMessage,
      close(socket) {
        for (const dispose of socket.data.active) void Promise.resolve().then(dispose).catch(() => {});
        socket.data.active.clear();
        for (const detach of socket.data.detachSessions) detach();
        socket.data.detachSessions.clear();
        socket.data.handles.clear();
      },
    },
  });
  const url = new URL(server.url);
  url.searchParams.set('token', token);
  return { server, token, url: url.href, sessions };
}

if (import.meta.main) {
  await buildApp();
  const { url } = await startBridge();
  console.log(`Bridge StasiunAI: ${url}`);
}
