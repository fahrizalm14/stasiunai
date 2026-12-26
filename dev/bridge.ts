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
const KILL_SIGNALS = new Set<string>(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGHUP']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw rpcError('EINVAL', `${label} harus berupa teks.`);
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, label);
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw rpcError('EINVAL', `${label} harus berupa daftar teks.`);
  }
  return value;
}

function requireSafeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw rpcError('EINVAL', `${label} harus berupa bilangan bulat.`);
  }
  return value;
}

function requireFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw rpcError('EINVAL', `${label} harus berupa angka.`);
  }
  return value;
}

function isKillSignal(value: string): value is KillSignal {
  return KILL_SIGNALS.has(value);
}

function optionalKillSignal(value: unknown): KillSignal | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !isKillSignal(value)) {
    throw rpcError('EINVAL', 'Sinyal proses tidak valid.');
  }
  return value;
}

function parseEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw rpcError('EINVAL', 'Variabel env harus berupa objek.');
  const env: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') throw rpcError('EINVAL', 'Nilai env harus berupa teks.');
    env[key] = item;
  }
  return env;
}

function parseSpawnOptions(value: unknown): SpawnOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw rpcError('EINVAL', 'Opsi proses harus berupa objek.');
  const cwd = optionalString(value.cwd, 'cwd');
  const env = parseEnv(value.env);
  return { ...(cwd !== undefined ? { cwd } : {}), ...(env !== undefined ? { env } : {}) };
}

function parseRunOptions(value: unknown): RunOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw rpcError('EINVAL', 'Opsi run harus berupa objek.');
  const base = parseSpawnOptions(value);
  const input = optionalString(value.input, 'input');
  const timeout = value.timeout === undefined ? undefined : requireFiniteNumber(value.timeout, 'timeout');
  return {
    ...base,
    ...(input !== undefined ? { input } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  };
}

function parsePtyOptions(value: unknown): PtyOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw rpcError('EINVAL', 'Opsi PTY harus berupa objek.');
  const cwd = optionalString(value.cwd, 'cwd');
  const cols = value.cols === undefined ? undefined : requireFiniteNumber(value.cols, 'cols');
  const rows = value.rows === undefined ? undefined : requireFiniteNumber(value.rows, 'rows');
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(cols !== undefined ? { cols } : {}),
    ...(rows !== undefined ? { rows } : {}),
  };
}

function send(socket: BridgeSocket, message: unknown) {
  if (socket.readyState === 1) socket.send(JSON.stringify(message));
}

function sendError(socket: BridgeSocket, id: number, error: unknown) {
  const message = isRecord(error) && typeof error.message === 'string' ? error.message : String(error);
  const code = errorCode(error);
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
      send(socket, { handle: id, event: 'error', args: [{ message: error.message, code: errorCode(error) }] });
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
      if (method === 'write') return entry.handle.write(requireString(args[0], 'Data stdin'));
      if (method === 'end') return entry.handle.end();
      return entry.handle.kill(optionalKillSignal(args[0]));
    }
    if (method !== 'kill' && method !== 'end') throw rpcError('ESRCH', 'Proses sudah berhenti.');
  }

  function controlPty(method: 'write' | 'resize' | 'kill', handleId: number, args: unknown[]) {
    const entry = handles.get(handleId);
    if (entry?.kind === 'pty') {
      if (method === 'write') return entry.handle.write(requireString(args[0], 'Data PTY'));
      if (method === 'resize') {
        return entry.handle.resize(requireFiniteNumber(args[0], 'cols'), requireFiniteNumber(args[1], 'rows'));
      }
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
    'session.start': (_, id, cmd, args, opts) => sessions.start(
      requireString(id, 'ID sesi'),
      requireString(cmd, 'Perintah sesi'),
      requireStringArray(args, 'Argumen sesi'),
      opts,
    ),
    'session.attach': (callId, turnId, fromSeq) => attachSession(
      callId,
      requireString(turnId, 'ID giliran'),
      fromSeq === undefined ? 0 : requireSafeInt(fromSeq, 'fromSeq'),
    ),
    'session.status': (_, id) => sessions.status(requireString(id, 'ID sesi')),
    'session.list': () => sessions.list(),
    'session.write': (_, id, data) => sessions.write(requireString(id, 'ID sesi'), requireString(data, 'Data stdin')),
    'session.end': (_, id) => sessions.end(requireString(id, 'ID sesi')),
    'session.kill': (_, id, signal) => sessions.kill(requireString(id, 'ID sesi'), optionalKillSignal(signal)),
    accessState: () => platform.accessState(),
    requestAccess: () => platform.requestAccess(),
    'proc.spawn': (id, cmd, args, opts) => watchProcess(
      id,
      requireString(cmd, 'Perintah proses'),
      requireStringArray(args, 'Argumen proses'),
      parseSpawnOptions(opts),
    ),
    'proc.run': (_, cmd, args, opts) => collectProcess(
      (...spawnArgs) => trackProcess(socket, platform, ...spawnArgs),
      requireString(cmd, 'Perintah proses'),
      requireStringArray(args, 'Argumen proses'),
      parseRunOptions(opts),
    ),
    'proc.write': (_, id, ...args) => controlProc('write', requireSafeInt(id, 'ID proses'), args),
    'proc.end': (_, id, ...args) => controlProc('end', requireSafeInt(id, 'ID proses'), args),
    'proc.kill': (_, id, ...args) => controlProc('kill', requireSafeInt(id, 'ID proses'), args),
    'pty.spawn': (id, opts) => watchPty(id, parsePtyOptions(opts)),
    'pty.write': (_, id, ...args) => controlPty('write', requireSafeInt(id, 'ID PTY'), args),
    'pty.resize': (_, id, ...args) => controlPty('resize', requireSafeInt(id, 'ID PTY'), args),
    'pty.kill': (_, id, ...args) => controlPty('kill', requireSafeInt(id, 'ID PTY'), args),
    'fs.readText': (_, path) => platform.fs.readText(requireString(path, 'Path file')),
    'fs.writeText': (_, path, data) => platform.fs.writeText(requireString(path, 'Path file'), requireString(data, 'Isi file')),
    'fs.appendText': (_, path, data) => platform.fs.appendText(requireString(path, 'Path file'), requireString(data, 'Isi file')),
    'fs.list': (_, path) => platform.fs.list(requireString(path, 'Path folder')),
    'fs.exists': (_, path) => platform.fs.exists(requireString(path, 'Path file')),
    'fs.mkdirp': (_, path) => platform.fs.mkdirp(requireString(path, 'Path folder')),
    'fs.trash': (_, path) => platform.fs.trash(requireString(path, 'Path file')),
    'fs.rename': (_, from, to) => platform.fs.rename(requireString(from, 'Path asal'), requireString(to, 'Path tujuan')),
    'fs.home': () => platform.fs.home(),
    'app.notify': (_, text) => platform.app.notify(requireString(text, 'Teks notifikasi')),
    'app.setBadge': (_, text) => platform.app.setBadge(requireString(text, 'Teks badge')),
    'app.openPath': (_, path) => platform.app.openPath(requireString(path, 'Path file')),
  };
}

async function onMessage(socket: BridgeSocket, raw: string | Buffer) {
  let request: unknown;
  try {
    request = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
  } catch {
    return;
  }
  if (!isRecord(request)) return;
  const { id, method, args } = request;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || !Array.isArray(args)) return;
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
