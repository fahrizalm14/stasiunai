// Local relay between an agent CLI and the app-owned MCP session. The CLI runs `nc -U <socket>` as an
// ordinary stdio server, so no TCP port is opened and no credential reaches the CLI's configuration.
import type { Platform, ProcessHandle } from '../../platform/contract.js';
import { isRecord, type Loose } from '../untrusted.js';
import { McpError, MESSAGE_LIMIT, parseMessage, SUPPORTED_PROTOCOLS, LATEST_PROTOCOL } from './protocol.js';

const NC = '/usr/bin/nc';
const MAX_CONNECTIONS = 8;
// sockaddr_un allows 104 bytes including the terminator on macOS.
const MAX_PATH = 103;
// Background replacements of a failed listener: the first at once, the others after a growing pause.
// Every ready() call, so every turn, starts with a full budget.
const MAX_RETRIES = 3;
const RETRY_MS = 250;
const POLL_MS = 20;

export interface RelayHandler {
  info: () => Promise<Loose>;
  request: (method: string, params: Loose, signal: AbortSignal) => Promise<Loose>;
  /** Called when the number of connected agents changes. */
  connections: (count: number) => void;
}

interface ListenerState {
  /** The socket accepted clients, so losing this listener calls for a replacement. */
  ready: boolean;
  /** An agent sent data through this listener. */
  served: boolean;
  ended: boolean;
  stderr: string;
}

export interface Relay {
  command: string;
  args: string[];
  ready: () => Promise<void>;
  notify: (message: Loose) => void;
  close: () => void;
}

/**
 * Create the private socket directory once per host. Only processes are used, because the hidden page that
 * owns agent turns has no file permissions.
 */
export async function relayDirectory(platform: Platform, home?: string): Promise<string> {
  const run = (command: string, args: string[]) => platform.proc.run(command, args, { cwd: '/', timeout: 5000 });
  const base = (home ?? (await run('/usr/bin/printenv', ['HOME'])).stdout.trim()).replace(/\/$/, '');
  if (!base.startsWith('/')) throw new Error('Folder home tidak ditemukan.');
  const dir = base + '/.stasiunai/run';
  for (const [command, args] of [['/bin/mkdir', ['-p', dir]], ['/bin/chmod', ['700', dir]]] as const) {
    if ((await run(command, [...args])).code !== 0) throw new Error('Folder penghubung MCP tidak bisa diamankan.');
  }
  return dir;
}

export function createRelay(platform: Platform, dir: string, id: string, handler: RelayHandler): Relay {
  const path = `${dir}/${id}.sock`;
  if (new TextEncoder().encode(path).length > MAX_PATH) throw new Error('Alamat penghubung MCP terlalu panjang.');
  const live = new Set<ProcessHandle>();
  let waiting: Promise<void> | null = null;
  let listener: ProcessHandle | null = null;
  let closed = false;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const remove = () => platform.proc.run('/bin/rm', ['-f', path], { cwd: dir, timeout: 5000 });
  const pause = () => new Promise(resolve => setTimeout(resolve, POLL_MS));

  async function listen() {
    await remove();
    if (closed) return;
    const handle = platform.proc.spawn(NC, ['-l', '-U', path], { cwd: dir });
    listener = handle;
    const state = serve(handle);
    for (let attempt = 0; attempt < 100 && !closed && !state.served && !state.ended; attempt++) {
      const { code } = await platform.proc.run('/bin/test', ['-S', path], { cwd: dir, timeout: 5000 });
      if (code === 0 && !state.ended) {
        state.ready = true;
        return;
      }
      await pause();
    }
    if (closed || state.served) return;
    if (listener === handle) listener = null;
    if (!state.ended) void handle.kill('SIGTERM').catch(() => {});
    // The exit can arrive before the last error output.
    else if (!state.stderr) await pause();
    const reason = state.stderr.replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`Penghubung MCP tidak bisa disiapkan${reason ? `: ${reason}` : '.'}`);
  }
  function ready(): Promise<void> {
    if (closed) return Promise.reject(new McpError('CLOSED', 'Sesi MCP ditutup.'));
    if (waiting) return waiting;
    const current = listen().catch(error => {
      if (waiting === current) waiting = null;
      throw error;
    });
    waiting = current;
    return current;
  }
  function replace() {
    if (!closed && live.size < MAX_CONNECTIONS) void ready().catch(retry);
  }
  /** Replace a failed listener later, and give up when it keeps failing. */
  function retry() {
    if (closed || retryTimer || retries >= MAX_RETRIES) return;
    retryTimer = setTimeout(() => { retryTimer = null; replace(); }, RETRY_MS * retries++);
    (retryTimer as { unref?: () => void }).unref?.();
  }
  function release(handle: ProcessHandle): boolean {
    if (listener !== handle) return false;
    listener = null;
    waiting = null;
    return true;
  }

  function serve(handle: ProcessHandle): ListenerState {
    const state: ListenerState = { ready: false, served: false, ended: false, stderr: '' };
    const requests = new Map<unknown, AbortController>();
    let buffer = '';
    const write = (message: Loose) => { void handle.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n').catch(() => {}); };
    async function answer(id: unknown, method: string, params: Loose) {
      const stop = new AbortController();
      requests.set(id, stop);
      try {
        write({ id, result: method === 'initialize' ? await initialize(params) : method === 'ping' ? {}
          : await handler.request(method, params, stop.signal) });
      } catch (error) {
        const rpc = error instanceof McpError
          ? { code: error.rpcCode ?? -32000, message: error.message }
          : { code: -32000, message: 'Koneksi MCP gagal.' };
        write({ id, error: rpc });
      } finally { requests.delete(id); }
    }
    async function initialize(params: Loose): Promise<Loose> {
      const info = await handler.info();
      const wanted = String(params.protocolVersion ?? '');
      return { ...info, protocolVersion: SUPPORTED_PROTOCOLS.includes(wanted) ? wanted : LATEST_PROTOCOL };
    }
    function end() {
      if (state.ended) return;
      state.ended = true;
      peers.delete(handle);
      for (const stop of requests.values()) stop.abort();
      if (live.delete(handle)) handler.connections(live.size);
      // listen() itself reports a listener that ends before its socket is ready.
      if (state.ready && release(handle)) retry();
    }
    handle.onOutput('stderr', chunk => { if (state.stderr.length < 1000) state.stderr += chunk; });
    handle.onOutput('stdout', chunk => {
      if (state.ended) return;
      if (!state.served) {
        state.served = true;
        retries = 0;
        live.add(handle);
        handler.connections(live.size);
        if (release(handle)) replace();
      }
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      if (buffer.length > MESSAGE_LIMIT) return void handle.kill('SIGTERM').catch(() => {});
      for (const line of lines) {
        const message = parseMessage(line);
        if (!message || typeof message.method !== 'string') continue;
        const params = isRecord(message.params) ? message.params : {};
        if (message.id !== undefined) void answer(message.id, message.method, params);
        else if (message.method === 'notifications/cancelled') requests.get(params.requestId)?.abort();
      }
    });
    handle.onExit(end);
    handle.onError(end);
    if (!state.ended) peers.set(handle, write);
    return state;
  }
  const peers = new Map<ProcessHandle, (message: Loose) => void>();

  return {
    command: NC, args: ['-U', path],
    ready() { retries = 0; return ready(); },
    notify(message) { for (const handle of live) peers.get(handle)?.({ method: message.method, params: message.params }); },
    close() {
      if (closed) return;
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      for (const handle of [listener, ...live]) void handle?.kill('SIGTERM').catch(() => {});
      void remove().catch(() => {});
    },
  };
}
