/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {import('../../platform/contract.js').ProcessHandle} ProcessHandle */

import { createWarmEntry, runWarmTurn, takeWarmEntry, warmPoolKey } from './warm-pool.js';

/**
 * @typedef (
 *   {type: 'session', sessionId: string} |
 *   {type: 'text', delta: string, answerOffset?: number} |
 *   {type: 'step', kind: 'tool'|'command'|'file'|'plan'|'thinking'|'input', title: string,
 *     detail: string, state: 'running'|'done'|'error', key?: string, output?: boolean,
 *     info?: import('../step-info.js').StepInfo} |
 *   {type: 'usage', inputTokens: number, outputTokens: number, cacheWriteTokens?: number,
 *     cacheReadTokens?: number, thinkingTokens?: number, contextTokens?: number, contextWindow?: number} |
 *   {type: 'limit', agent: 'claude'|'codex'|'agy', resetsAt: string|null, utilization: number|null,
 *     status: string|null} |
 *   {type: 'info', message: string} |
 *   {type: 'denied', tool: string, path?: string, write: boolean, key?: string} |
 *   {type: 'error', code: string, message: string} |
 *   {type: 'done', status: 'success'|'error'|'stopped'}
 * ) AgentEvent
 */

/**
 * @typedef {Object} AgentOptions
 * @property {string} prompt
 * @property {string} cwd
 * @property {string} [model]
 * @property {Partial<Record<'low'|'medium'|'high'|'max', string>>} [modelVariants]
 * @property {'low'|'medium'|'high'|'max'} [effort]
 * @property {'read-only'|'workspace-write'|'full'|'read'|'edit'} [permission]
 * @property {string} [sessionId]
 * @property {boolean} [minimal] Disable tools and session persistence for lightweight internal tasks.
 * @property {boolean} [keepAlive] Keep stream-json CLI process warm across turns of the same session.
 * @property {number} [warmIdleMs] Override idle timeout for warm processes (tests).
 * @property {import('../step-info.js').StepInfo['todos']} [planTasks]
 * @property {boolean} [remote]
 * @property {string} [project]
 * @property {AbortSignal} [signal]
 * @property {string} [command] Absolute path to Claude, Antigravity, or Bun.
 * @property {string} [codexPath] Absolute path to the Codex JavaScript launcher.
 * @property {string} [bunPath] Alternate absolute Bun path for Codex.
 * @property {(send: ((text: string, id: string) => boolean) | null) => void} [onInput] Streaming-input agents
 *   hand over a function that adds a user message to the running turn; null once input has closed.
 */

/**
 * Streaming stdin for agents that read user messages while a turn runs.
 * @typedef {{ initial: string, encode: (text: string) => string }} StreamInput
 */

export function lineBuffer() {
  let pending = '';
  return {
    push(chunk) {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      return lines.map(line => line.replace(/\r$/, ''));
    },
    flush() {
      const line = pending;
      pending = '';
      return line ? [line.replace(/\r$/, '')] : [];
    },
  };
}

export function absoluteCommand(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw Object.assign(new Error('Path perintah harus absolut.'), { code: 'EINVAL' });
  }
  return path;
}

async function workingDirectory(platform, cwd) {
  if (cwd?.startsWith('/')) return cwd;
  const home = await platform.fs.home();
  if (!cwd || cwd === '~') return home;
  return home + '/' + (cwd.startsWith('~/') ? cwd.slice(2) : cwd);
}

export function permissionPreset(permission = 'workspace-write') {
  if (permission === 'read-only' || permission === 'read') return 'read';
  if (permission === 'workspace-write' || permission === 'edit') return 'edit';
  if (permission === 'full') return 'full';
  throw Object.assign(new Error(`Preset izin tidak dikenal: ${permission}`), { code: 'EINVAL' });
}

export function parseRecord(line) {
  try {
    const value = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function asText(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** @param {import('../step-info.js').StepInfo} [info] Structured metadata (path, diff, command, todos). */
export function step(kind, title, detail = '', state = 'done', info = undefined) {
  const event = { type: 'step', kind, title: asText(title), detail: asText(detail), state };
  return info ? { ...event, info } : event;
}

export function unknownStep(record) {
  return step('tool', 'Aktivitas agen', record);
}

export function stepState(value, fallback = 'done') {
  const status = typeof value === 'string' ? value.toLowerCase() : '';
  if (/fail|error|cancel|denied|reject/.test(status)) return 'error';
  if (/active|running|progress|start|pending|queued/.test(status)) return 'running';
  if (/done|success|complet|finish/.test(status)) return 'done';
  return fallback;
}

export function snapshotDelta(snapshots, key, text) {
  if (typeof text !== 'string' || !text) return [];
  const previous = snapshots.get(key) ?? '';
  const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
  snapshots.set(key, text);
  return delta ? [{ type: 'text', delta }] : [];
}

export function sessionEvent(state, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId === state.sessionId) return [];
  state.sessionId = sessionId;
  return [{ type: 'session', sessionId }];
}

export function usageEvent(usage, { inputIncludesCache = true, contextTokens, contextWindow } = {}) {
  const rawInput = usage?.input_tokens ?? usage?.inputTokens ?? usage?.prompt_tokens;
  const rawOutput = usage?.output_tokens ?? usage?.outputTokens ?? usage?.completion_tokens;
  const rawCacheWrite = usage?.cache_creation_input_tokens ?? usage?.cache_write_input_tokens
    ?? usage?.cache_write_tokens ?? usage?.cacheWriteTokens;
  const rawCacheRead = usage?.cache_read_input_tokens ?? usage?.cached_input_tokens
    ?? usage?.cache_read_tokens ?? usage?.cacheReadTokens;
  const rawThinking = usage?.thinking_tokens ?? usage?.reasoning_output_tokens
    ?? usage?.output_tokens_details?.thinking_tokens ?? usage?.thinkingTokens;
  if (typeof rawInput !== 'number' && typeof rawOutput !== 'number'
    && typeof rawCacheWrite !== 'number' && typeof rawCacheRead !== 'number') return [];
  const cacheWriteTokens = Number.isFinite(rawCacheWrite) && rawCacheWrite > 0 ? rawCacheWrite : 0;
  const cacheReadTokens = Number.isFinite(rawCacheRead) && rawCacheRead > 0 ? rawCacheRead : 0;
  const thinkingTokens = Number.isFinite(rawThinking) && rawThinking > 0 ? rawThinking : 0;
  const baseInput = Number.isFinite(rawInput) ? rawInput : 0;
  const inputTokens = inputIncludesCache ? baseInput : baseInput + cacheWriteTokens + cacheReadTokens;
  const outputTokens = Number.isFinite(rawOutput) ? rawOutput : 0;
  const ctxTok = Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : 0;
  const ctxWin = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
  return [{
    type: 'usage',
    inputTokens,
    outputTokens,
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(thinkingTokens > 0 ? { thinkingTokens } : {}),
    ...(ctxTok > 0 ? { contextTokens: ctxTok } : {}),
    ...(ctxWin > 0 ? { contextWindow: ctxWin } : {}),
  }];
}

export function pickUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.inputTokens ?? 0);
  const outputTokens = Number(usage.outputTokens ?? 0);
  const cacheWriteTokens = Number(usage.cacheWriteTokens ?? 0);
  const cacheReadTokens = Number(usage.cacheReadTokens ?? 0);
  const thinkingTokens = Number(usage.thinkingTokens ?? 0);
  const contextTokens = Number(usage.contextTokens ?? 0);
  const contextWindow = Number(usage.contextWindow ?? 0);
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    ...(Number.isFinite(cacheWriteTokens) && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(Number.isFinite(thinkingTokens) && thinkingTokens > 0 ? { thinkingTokens } : {}),
    ...(Number.isFinite(contextTokens) && contextTokens > 0 ? { contextTokens } : {}),
    ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
  };
}

export function limitEvent(agent, info = {}) {
  const reset = info.resetsAt ?? info.resets_at ?? info.reset_at;
  const numeric = typeof reset === 'string' && reset.trim() ? Number(reset) : reset;
  const milliseconds = Number.isFinite(numeric) ? (numeric > 1e12 ? numeric : numeric * 1000)
    : typeof reset === 'string' ? Date.parse(reset) : NaN;
  const date = new Date(milliseconds);
  const utilization = info.utilization ?? (Number.isFinite(info.used_percent) ? info.used_percent / 100 : null);
  return {
    type: 'limit', agent,
    resetsAt: Number.isFinite(date.getTime()) ? date.toISOString() : null,
    utilization: Number.isFinite(utilization) ? utilization : null,
    status: typeof info.status === 'string' ? info.status.toLowerCase() : null,
  };
}

const WRITE_TOOLS = /^(write|edit|multiedit|notebookedit|apply_patch|patch|file_change|create|delete|write_to_file|replace_file_content|multi_replace_file_content)$/i;

/**
 * A tool call that the CLI itself reports as refused by its permission policy.
 * @param {{tool?: unknown, path?: unknown, write?: boolean, key?: unknown}} denial
 */
export function deniedEvent({ tool, path, write, key }) {
  const name = typeof tool === 'string' && tool.trim() ? tool.trim() : 'Alat';
  const event = { type: 'denied', tool: name, write: write ?? WRITE_TOOLS.test(name) };
  if (typeof path === 'string' && path) event.path = path;
  if (typeof key === 'string' && key) event.key = key;
  return event;
}

export function quotaError(code, message) {
  return /\b429\b|rate[ _-]*limit|usage[ _-]*limit|quota|resource[ _-]*exhausted|too many requests/i
    .test(`${code} ${message}`);
}

export function failureEvents(agent, source, fallback = 'ECLI') {
  const code = asText(source?.code ?? source?.error_code ?? source?.status ?? fallback);
  const details = source?.message ?? source?.detail ?? source?.error
    ?? (typeof source === 'string' ? source : '');
  const message = (Array.isArray(details) ? details.map(asText).join('\n') : asText(details))
    || 'Agen gagal menjalankan permintaan.';
  const reset = message.match(/\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/i)?.[0];
  const info = { ...source, status: 'blocked', resetsAt: source?.resetsAt ?? source?.resets_at ?? source?.reset_at ?? reset };
  const limit = quotaError(code, message) ? [limitEvent(agent, info)] : [];
  return [...limit, { type: 'error', code, message }];
}

export function terminalStatus(status) {
  return typeof status === 'string' && /^(?:interrupted|stopped|cancel(?:l)?ed|aborted)$/i.test(status)
    ? 'stopped' : 'error';
}

export const STOP_GRACE_MS = 5_000;
const STOP_CONFIRM_MS = 1_000;
const MAX_ACTIVE_AGENTS = 8;
const activeAgents = new WeakMap();

/** Attach before output consumption so stopping also works while the iterator is paused. */
export function stopProcess(handle, signal, graceMs = STOP_GRACE_MS, onTimeout) {
  let timer;
  let stopping = false;
  let finished = false;
  const kill = name => Promise.resolve().then(() => handle.kill(name)).catch(() => {});
  function stop() {
    if (finished || stopping) return;
    stopping = true;
    timer = setTimeout(() => {
      if (finished) return;
      void kill('SIGKILL');
      if (onTimeout) timer = setTimeout(onTimeout, STOP_CONFIRM_MS);
    }, graceMs);
    void kill('SIGINT');
  }
  function finish() {
    finished = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  return { stop, finish };
}

function processEvents(handle, agent, parseLine, signal, release, state, onDone = null) {
  const lines = lineBuffer();
  const pending = [];
  const stopper = stopProcess(handle, signal, STOP_GRACE_MS, () => finish(null, null, null, true));
  let stderr = '';
  let closed = false;
  let wake;
  let status;
  let reportedError = false;
  let hasLimit = false;
  const notes = new Set();

  function queue(events) {
    for (const event of events) {
      if (event.type === 'done') {
        status = event.status;
        onDone?.();
      } else {
        if (event.type === 'info') {
          if (notes.has(event.message)) continue;
          notes.add(event.message);
        }
        if (event.type === 'error') reportedError = true;
        if (event.type === 'limit') hasLimit = true;
        pending.push(event);
      }
    }
    wake?.();
  }

  function parse(line) {
    try {
      queue(parseLine(line, state));
    } catch {
      if (!reportedError) queue([{
        type: 'error', code: 'EPROTO', message: 'Keluaran agen tidak dapat diproses.',
      }]);
      reportedError = true;
    }
  }

  function finish(code, exitSignal, error, stopTimedOut = false) {
    if (closed) return;
    closed = true;
    onDone?.();
    stopper.finish();
    release();
    for (const line of lines.flush()) parse(line);
    if (stopTimedOut) {
      status = 'error';
      queue([{ type: 'error', code: 'ETIMEDOUT', message: 'Host tidak mengonfirmasi proses telah berhenti.' }]);
    } else if (signal?.aborted) status = 'stopped';
    else if (error || code !== 0 || exitSignal) {
      if (status !== 'stopped') {
        status = 'error';
        const message = stderr.trim() || (exitSignal ? `Proses berhenti karena ${exitSignal}.`
          : `Proses keluar dengan kode ${code}.`);
        if (!reportedError) queue(failureEvents(agent, error ?? { message }));
        else if (!hasLimit && quotaError('', message)) queue([limitEvent(agent, { status: 'blocked' })]);
      }
    } else if (!reportedError && (status === undefined || status === 'success')) {
      const diagnostics = stderr.split(/\r?\n/).map(line => line.trim());
      queue(diagnostics.filter(line => line && !(agent === 'codex' && line === 'Reading additional input from stdin...'))
        .map(line => ({ type: 'info', message: line })));
    }
    pending.push({ type: 'done', status: status === 'stopped' ? status
      : reportedError ? 'error' : status ?? 'success' });
    wake?.();
  }

  handle.onOutput('stdout', chunk => {
    if (!closed) for (const line of lines.push(chunk)) parse(line);
  });
  handle.onOutput('stderr', chunk => { stderr = (stderr + chunk).slice(-32_768); });
  handle.onExit((code, exitSignal) => finish(code, exitSignal));
  handle.onError(error => finish(null, null, error));

  return {
    async *[Symbol.asyncIterator]() {
      try {
        while (!closed || pending.length) {
          if (!pending.length) await new Promise(resolve => { wake = resolve; });
          wake = undefined;
          for (const event of pending.splice(0)) yield event;
        }
      } finally {
        if (!closed) stopper.stop();
      }
    },
  };
}

/**
 * @param {Platform} platform
 * @param {AgentOptions} opts
 * @returns {AsyncIterable<AgentEvent>}
 */
export async function* runAgent(platform, opts, agent, buildCommand, parseLine, stdin) {
  if (opts.signal?.aborted) {
    yield { type: 'done', status: 'stopped' };
    return;
  }
  let handle;
  let warmEntry = null;
  let release;
  const isStreamInput = stdin !== null && typeof stdin === 'object';
  const useWarm = Boolean(opts.keepAlive && isStreamInput && !opts.minimal);
  try {
    if (opts.remote && agent !== 'agy') {
      throw Object.assign(new Error('Mode remote hanya tersedia untuk Antigravity.'), { code: 'ENOSYS' });
    }
    const cwd = await workingDirectory(platform, opts.cwd);
    const poolKey = useWarm ? warmPoolKey(agent, cwd, opts) : '';
    if (useWarm) warmEntry = takeWarmEntry(platform, poolKey, opts.sessionId);
    const [cmd, args] = warmEntry ? [null, null] : await buildCommand(platform, { ...opts, cwd });
    if (opts.signal?.aborted) {
      yield { type: 'done', status: 'stopped' };
      return;
    }
    const count = activeAgents.get(platform) ?? 0;
    if (count >= MAX_ACTIVE_AGENTS) {
      throw Object.assign(new Error('Delapan agen sedang berjalan.'), { code: 'EAGAIN' });
    }
    activeAgents.set(platform, count + 1);
    release = () => activeAgents.set(platform, activeAgents.get(platform) - 1);
    if (!warmEntry) {
      handle = platform.proc.spawn(absoluteCommand(cmd), args, { cwd });
      if (useWarm) warmEntry = createWarmEntry(platform, handle, agent, poolKey, opts.sessionId ?? null);
    }
  } catch (error) {
    release?.();
    if (!opts.signal?.aborted) yield* failureEvents(agent, error);
    yield { type: 'done', status: opts.signal?.aborted ? 'stopped' : 'error' };
    return;
  }
  const state = {};
  if (opts.permission && permissionPreset(opts.permission) === 'read') state.readOnly = true;
  if (agent === 'claude' && opts.sessionId) {
    state.resumedSessionId = opts.sessionId;
    state.planTasks = new Map((opts.planTasks ?? []).filter(task => task.taskId)
      .map(task => [task.taskId, { ...task }]));
  }
  if (warmEntry) {
    yield* runWarmTurn(platform, warmEntry, parseLine, opts, release, state, stdin);
    return;
  }
  if (isStreamInput) {
    yield* streamingTurn(handle, agent, parseLine, opts, release, state, stdin);
    return;
  }
  const events = processEvents(handle, agent, parseLine, opts.signal, release, state);
  void (async () => {
    try {
      if (stdin !== undefined) await handle.write(stdin);
    } finally {
      await handle.end();
    }
  })().catch(() => {});
  yield* events;
}

/**
 * Keep stdin open while the turn runs so the user can add messages; the agent reads them after its
 * current tool calls. stdin closes on the final result (the parser holds it back while sent messages
 * are unread), so the process exits like a one-shot turn.
 * @param {StreamInput} input
 */
function streamingTurn(handle, agent, parseLine, opts, release, state, input) {
  let open = true;
  state.pendingInput = [];
  const close = () => {
    if (!open) return;
    open = false;
    opts.onInput?.(null);
    void Promise.resolve().then(() => handle.end()).catch(() => {});
  };
  const events = processEvents(handle, agent, parseLine, opts.signal, release, state, close);
  const write = text => Promise.resolve().then(() => handle.write(text));
  void write(input.initial).catch(close);
  opts.onInput?.((text, id) => {
    if (!open || opts.signal?.aborted || typeof text !== 'string' || !text.trim()) return false;
    state.pendingInput.push({ id, text });
    void write(input.encode(text)).catch(close);
    return true;
  });
  opts.signal?.addEventListener('abort', close, { once: true });
  return events;
}
