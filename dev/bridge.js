import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionHost } from './bridge-sessions.js';
import { collectProcess, createNodePlatform } from '../src/platform/node.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const blockedName = /^(?:\.|auth\.json$|oauth_creds\.json$)/i;

function send(socket, message) {
  if (socket.readyState === 1) socket.send(JSON.stringify(message));
}

function sendError(socket, id, error) {
  send(socket, { id, error: { message: error?.message ?? String(error), code: error?.code } });
}

function rpcError(code, message) {
  return Object.assign(new Error(message), { code });
}

function trackProcess(socket, platform, cmd, args, opts) {
  const handle = platform.proc.spawn(cmd, args, opts);
  const dispose = () => handle.kill('SIGKILL');
  socket.data.active.add(dispose);
  handle.onExit(() => socket.data.active.delete(dispose));
  handle.onError(() => socket.data.active.delete(dispose));
  return handle;
}

function methods(socket, platform, sessions) {
  const { handles, active } = socket.data;

  function watchProcess(id, ...args) {
    const handle = trackProcess(socket, platform, ...args);
    handles.set(id, { kind: 'proc', handle });
    for (const channel of ['stdout', 'stderr']) {
      handle.onOutput(channel, chunk => send(socket, { handle: id, event: channel, args: [chunk] }));
    }
    handle.onExit((code, signal) => {
      handles.delete(id);
      send(socket, { handle: id, event: 'exit', args: [code, signal] });
    });
    handle.onError(error => {
      handles.delete(id);
      send(socket, { handle: id, event: 'error', args: [{ message: error.message, code: error.code }] });
    });
    return handle.pid;
  }

  function watchPty(id, opts) {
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

  function control(kind, method, handleId, args) {
    const entry = handles.get(handleId);
    if (entry?.kind === kind) return entry.handle[method](...args);
    if (method !== 'kill' && method !== 'end') throw rpcError('ESRCH', 'Proses sudah berhenti.');
  }

  // Persistent sessions outlive this socket: closing only detaches the listener, it never kills.
  const attached = new Map();
  function attachSession(callId, turnId, fromSeq) {
    attached.get(callId)?.detach();
    const info = sessions.attach(turnId, fromSeq, (event, args) => send(socket, { handle: callId, event, args }));
    attached.set(callId, info);
    socket.data.detachSessions.add(info.detach);
    return { ...(info.interactive ? { interactive: true } : {}), firstSeq: info.firstSeq, lastSeq: info.lastSeq, truncated: info.truncated };
  }

  const calls = {
    'session.start': (_, ...args) => sessions.start(...args),
    'session.attach': attachSession,
    'session.status': (_, id) => sessions.status(id),
    'session.list': () => sessions.list(),
    'session.write': (_, id, data) => sessions.write(id, data),
    'session.end': (_, id) => sessions.end(id),
    'session.kill': (_, id, signal) => sessions.kill(id, signal),
    accessState: (_, ...args) => platform.accessState(...args),
    requestAccess: (_, ...args) => platform.requestAccess(...args),
    'proc.spawn': watchProcess,
    'proc.run': (_, ...args) => collectProcess((...spawnArgs) => trackProcess(socket, platform, ...spawnArgs), ...args),
    'pty.spawn': watchPty,
  };
  for (const [group, names] of Object.entries({
    fs: ['readText', 'writeText', 'appendText', 'list', 'exists', 'mkdirp', 'trash', 'rename', 'home'],
    app: ['notify', 'setBadge', 'openPath'],
  })) {
    for (const name of names) calls[`${group}.${name}`] = (_, ...args) => platform[group][name](...args);
  }
  for (const [kind, names] of Object.entries({
    proc: ['write', 'end', 'kill'],
    pty: ['write', 'resize', 'kill'],
  })) {
    for (const name of names) calls[`${kind}.${name}`] = (_, id, ...args) => control(kind, name, id, args);
  }
  return calls;
}

async function onMessage(socket, raw) {
  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    return;
  }
  if (!request || !Number.isSafeInteger(request.id) || !Array.isArray(request.args)) return;
  const { id, method, args } = request;
  const { calls, seen } = socket.data;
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

async function staticFile(request, root, pathname, sessionCookie) {
  const missing = () => new Response('File tidak tersedia.', { status: 404 });
  try {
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
  } catch (error) {
    if (error.code === 'ENOENT' && pathname === '/') {
      return new Response('Bridge StasiunAI aktif. Halaman chat tersedia pada TAHAP 2.', {
        headers: {
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          ...(sessionCookie && { 'Set-Cookie': sessionCookie }),
        },
      });
    }
    return missing();
  }
}

function hasToken(value, token) {
  const provided = Buffer.from(value ?? '');
  const expected = Buffer.from(token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function startBridge({
  port = 0,
  token = randomBytes(32).toString('hex'),
  root = projectRoot,
  platform = createNodePlatform(),
  serve = options => Bun.serve(options),
} = {}) {
  const folder = await realpath(root);
  const sessions = createSessionHost({ platform });
  if (!token) throw rpcError('EINVAL', 'Token bridge wajib diisi.');
  // Cookies are shared by ports on the same host. Keep RPC credentials out of them.
  const httpSession = randomBytes(32).toString('hex');
  const server = serve({
    hostname: '127.0.0.1',
    port,
    fetch(request, server) {
      const expectedHost = `127.0.0.1:${server.port}`;
      const forbidden = message => new Response(message, {
        status: 403,
        headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
      });
      if (request.headers.get('host') !== expectedHost) return forbidden('Gunakan alamat bridge 127.0.0.1.');
      const url = new URL(request.url);
      const validToken = hasToken(url.searchParams.get('token'), token);
      if (url.pathname === '/ws') {
        const origin = request.headers.get('origin');
        if (!validToken || (origin && origin !== `http://${expectedHost}`)) return forbidden();
        const data = { handles: new Map(), active: new Set(), detachSessions: new Set(), seen: new Set(), calls: null };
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
  const { url } = await startBridge();
  console.log(`Bridge StasiunAI: ${url}`);
}
