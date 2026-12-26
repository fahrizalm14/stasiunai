import { record, text } from './cli-data.js';
import { serverConfig } from '../chat-extensions.js';
import { permissionPreset, parseRecord, type AgentEvent, type AgentOptions, type Platform, type ProcessHandle } from './common.js';
import { interactiveProtocol, type RpcFinish, type InteractiveOptions } from './interactive-protocols.js';

// The bridge retains the RPC state when a browser disconnects. Only normalized events enter replay.
/** Codex allows one process per thread, so a process held for background work must yield to the next turn. */
const writers = new Map<string, { yieldThread: () => Promise<void> }>();

export function interactiveProcess(raw: ProcessHandle, options: InteractiveOptions): ProcessHandle & { interactive: true } {
  let buffer = '';
  let ended = false;
  let startup: ReturnType<typeof setTimeout>;
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  let shutdown: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  let settled = false;
  let thread: string | undefined;
  let released = () => {};
  let stopping = false;
  const output = new Set<(chunk: string) => void>();
  const emit = (event: AgentEvent) => {
    for (const listener of output) listener(JSON.stringify(event) + '\n');
  };
  const kill = () => { if (!exited) void raw.kill('SIGKILL').catch(() => {}); };
  const term = () => { if (!exited) void raw.kill('SIGTERM').catch(kill); };
  /** `hold` ends the reply but keeps the process while background work runs; `finish(null)` then closes it. */
  const finish: RpcFinish = (event, hold = false) => {
    if (ended) return;
    clearTimeout(startup);
    if (event && !settled) {
      settled = true;
      emit(event);
    }
    if (hold) return;
    ended = true;
    termTimer = setTimeout(term, 200);
    shutdown = setTimeout(kill, 1500);
    void raw.end().catch(term);
  };
  const fail = () => {
    if (ended) return;
    if (!settled) emit({ type: 'error', message: 'Komunikasi izin dengan CLI terputus.', code: 'EPROTO' });
    finish({ type: 'done', status: 'error' });
  };
  /** Codex orphans its running commands on SIGINT, so end the turn first and let it shut down cleanly. */
  const interrupt = async () => {
    if (stopping || exited) return;
    stopping = true;
    client.interrupt();
    clearTimeout(termTimer);
    termTimer = setTimeout(term, 500);
  };
  const gone = new Promise<void>(resolve => { released = resolve; });
  const writer = {
    /** Let the next turn write to this thread. A turn that has not replied yet keeps it. */
    async yieldThread() {
      if (!settled) return;
      client.abandon('Dihentikan karena pesan baru dikirim ke sesi ini.');
      finish(null);
      await gone;
    },
  };
  const client = interactiveProtocol(options, message => {
    if (ended) return;
    const wire = options.agent === 'agy' ? { jsonrpc: '2.0', ...message } : message;
    void raw.write(JSON.stringify(wire) + '\n').catch(fail);
  }, event => {
    if (event.type === 'session') {
      clearTimeout(startup);
      if (options.agent === 'codex') writers.set(thread = event.sessionId, writer);
    }
    emit(event);
  }, finish);

  raw.onOutput('stdout', chunk => {
    if (ended) return;
    buffer += chunk;
    const records = buffer.split('\n');
    buffer = records.pop() ?? '';
    if (buffer.length > 16 * 1024 * 1024) return fail();
    for (const line of records) {
      if (ended || !line.trim()) continue;
      const message = parseRecord(line);
      if (message) client.receive(message);
    }
  });
  function cleanup() {
    exited = true;
    if (thread && writers.get(thread) === writer) writers.delete(thread);
    released();
    clearTimeout(startup);
    clearTimeout(termTimer);
    clearTimeout(shutdown);
    if (!ended && !settled && !stopping) emit({ type: 'error', code: 'EPROTO', message: 'CLI berhenti sebelum giliran selesai.' });
    ended = true;
  }
  raw.onExit(cleanup);
  raw.onError(cleanup);
  startup = setTimeout(fail, 60000);
  queueMicrotask(async () => {
    if (options.agent === 'codex' && options.sessionId) await writers.get(options.sessionId)?.yieldThread();
    if (!ended) client.start();
  });
  return {
    pid: raw.pid,
    onOutput(channel, listener) {
      if (channel === 'stdout') output.add(listener);
      else raw.onOutput(channel, listener);
    },
    onExit: listener => raw.onExit((code, signal) => listener(settled ? 0 : code, settled ? null : signal)),
    onError: listener => raw.onError(listener),
    kill: signal => signal === 'SIGINT' && options.agent === 'codex' ? interrupt() : raw.kill(signal),
    end: () => ended ? Promise.resolve() : raw.end(),
    interactive: true,
    async write(data) {
      if (ended) return;
      const { id, allow } = parseRecord(data) ?? {};
      if (typeof id === 'string' && client.answer(id, allow)) emit({ type: 'approval-resolved', id });
    },
  };
}

export function interactiveOptions(agent: InteractiveOptions['agent'], opts: AgentOptions, cwd: string): InteractiveOptions {
  const servers = agent === 'agy' && !opts.sideChat && !opts.minimal
    ? Object.entries(serverConfig(opts, agent)).map(([name, config]) => {
      const entry = record(config);
      const url = text(entry.url);
      return url
        ? { name, type: 'http', url, headers: Object.entries(record(entry.headers)).map(([name, value]) => ({ name, value })) }
        : { ...entry, name, env: [] };
    })
    : [];
  return { agent, cwd, servers, ...(agent === 'codex' ? { serverNames: Object.keys(serverConfig(opts, agent)) } : {}), prompt: opts.prompt, sessionId: opts.minimal ? undefined : opts.sessionId, model: opts.model,
    effort: opts.effort, permission: opts.minimal ? 'read-only' : opts.permission, sideChat: Boolean(opts.sideChat),
    networkAccess: opts.networkAccess === true, mcpAccess: opts.mcpAccess === true,
    artifactOutput: opts.minimal ? undefined : opts.artifactOutput,
    protectWrites: Boolean(opts.protectWrites) };
}

export function canAsk(opts: AgentOptions) {
  return opts.permission === 'ask' && opts.onApproval && !opts.minimal && !opts.sideChat
    && !opts.remote;
}

/** Codex turns that run on `app-server`; the rest stay on one-shot `exec`. */
export function useAppServer(opts: AgentOptions, platform?: Platform) {
  if (canAsk(opts)) return true;
  return permissionPreset(opts.permission) === 'edit' && !opts.minimal && !opts.sideChat && !opts.remote && platform?.kind !== 'fake';
}
