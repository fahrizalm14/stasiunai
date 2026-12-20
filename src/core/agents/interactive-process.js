import { serverConfig } from '../chat-extensions.js';
import { interactiveProtocol } from './interactive-protocols.js';

// The bridge retains the RPC state when a browser disconnects. Only normalized events enter replay.
export function interactiveProcess(raw, options) {
  let buffer = '';
  let ended = false;
  let startup;
  let termTimer;
  let shutdown;
  let exited = false;
  let finishedNormally = false;
  const output = new Set();
  const emit = event => {
    for (const listener of output) listener(JSON.stringify(event) + '\n');
  };
  const kill = () => { if (!exited) void raw.kill('SIGKILL').catch(() => {}); };
  const term = () => { if (!exited) void raw.kill('SIGTERM').catch(kill); };
  const finish = event => {
    if (ended) return;
    ended = true;
    finishedNormally = true;
    clearTimeout(startup);
    emit(event);
    termTimer = setTimeout(term, 200);
    shutdown = setTimeout(kill, 1500);
    void raw.end().catch(term);
  };
  const fail = () => {
    if (ended) return;
    emit({ type: 'error', message: 'Komunikasi izin dengan CLI terputus.', code: 'EPROTO' });
    finish({ type: 'done', status: 'error' });
  };
  const client = interactiveProtocol(options, message => {
    if (ended) return;
    const wire = options.agent === 'agy' ? { jsonrpc: '2.0', ...message } : message;
    void raw.write(JSON.stringify(wire) + '\n').catch(fail);
  }, event => {
    if (event.type === 'session') clearTimeout(startup);
    emit(event);
  }, finish);

  raw.onOutput('stdout', chunk => {
    if (ended) return;
    buffer += chunk;
    const records = buffer.split('\n');
    buffer = records.pop();
    if (buffer.length > 16 * 1024 * 1024) return fail();
    for (const line of records) {
      if (ended || !line.trim()) continue;
      try { client.receive(JSON.parse(line)); } catch { fail(); }
    }
  });
  function cleanup() {
    exited = true;
    clearTimeout(startup);
    clearTimeout(termTimer);
    clearTimeout(shutdown);
    if (!ended) emit({ type: 'error', code: 'EPROTO', message: 'CLI berhenti sebelum giliran selesai.' });
    ended = true;
  }
  raw.onExit(cleanup);
  raw.onError(cleanup);
  startup = setTimeout(fail, 60000);
  queueMicrotask(() => { if (!ended) client.start(); });
  return {
    pid: raw.pid,
    onOutput(channel, listener) {
      if (channel === 'stdout') output.add(listener);
      else raw.onOutput(channel, listener);
    },
    onExit: listener => raw.onExit((code, signal) => listener(finishedNormally ? 0 : code, finishedNormally ? null : signal)),
    onError: listener => raw.onError(listener),
    kill: signal => raw.kill(signal),
    end: () => ended ? Promise.resolve() : raw.end(),
    interactive: true,
    async write(data) {
      if (ended) return;
      const { id, allow } = JSON.parse(data);
      if (client.answer(id, allow)) emit({ type: 'approval-resolved', id });
    },
  };
}

export function interactiveOptions(agent, opts, cwd) {
  const servers = agent === 'agy' && !opts.sideChat && !opts.minimal ? Object.entries(serverConfig(opts, agent)).map(([name, entry]) =>
    entry.url ? { name, type: 'http', url: entry.url, headers: Object.entries(entry.headers ?? {}).map(([name, value]) => ({ name, value })) } : { name, ...entry, env: [] }) : [];
  return { agent, cwd, servers, prompt: opts.prompt, sessionId: opts.minimal ? undefined : opts.sessionId, model: opts.model,
    effort: opts.effort, permission: opts.minimal ? 'read-only' : opts.permission, sideChat: Boolean(opts.sideChat),
    networkAccess: opts.networkAccess === true, mcpAccess: opts.mcpAccess === true,
    artifactOutput: opts.minimal ? undefined : opts.artifactOutput,
    protectWrites: Boolean(opts.protectWrites) };
}

export function canAsk(opts) {
  return opts.permission === 'ask' && opts.onApproval && !opts.minimal && !opts.sideChat
    && !opts.remote;
}
