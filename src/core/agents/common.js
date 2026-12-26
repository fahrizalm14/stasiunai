import { bindClaudeControl } from './claude-control.js';
/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {import('../../platform/contract.js').ProcessHandle} ProcessHandle */

import { interactiveProcess, interactiveOptions } from './interactive-process.js';
import {
  closeWarmProcesses, createWarmEntry, DEFAULT_PREWARM_IDLE_MS, hasWarmEntry, parkPrewarmEntry, runWarmTurn,
  takeWarmEntry, warmPoolKey,
} from './warm-pool.js';
import { processEvents, streamingTurn } from './process-stream.js';
import { isMissingSessionError, MISSING_SESSION_CODE } from './missing-session.js';

/** `sessions` is a bridge-only extension outside the host contract.
 * @typedef {import('../../platform/contract.js').Platform & {sessions?: any}} HostPlatform */

/**
 * @typedef {(
 *   {type: 'session', sessionId: string, model?: string} |
 *   {type: 'text', delta: string, answerOffset?: number} |
 *   {type: 'step', kind: 'tool'|'command'|'file'|'plan'|'thinking'|'input', title: string,
 *     detail: string, state: 'running'|'done'|'error', key?: string, output?: boolean,
 *     background?: boolean, backgroundInterrupted?: boolean,
 *     info?: import('../step-info.js').StepInfo} |
 *   {type: 'usage', inputTokens: number, outputTokens: number, cacheWriteTokens?: number,
 *     cacheReadTokens?: number, thinkingTokens?: number, contextTokens?: number, contextWindow?: number,
 *     usageScope?: 'turn'|'session'} |
 *   {type: 'limit', agent: 'claude'|'codex'|'agy', resetsAt: string|null, utilization: number|null,
 *     status: string|null, windows?: object} |
 *   {type: 'info', message: string} |
 *   {type: 'denied', tool: string, path?: string, write: boolean, key?: string} |
 *   {type: 'approval-resolved', id: string} |
 *   {type: 'approval', id: string, tool: string, path?: string, detail?: string, write: boolean} |
 *   {type: 'error', code: string, message: string} |
 *   {type: 'done', status: 'success'|'error'|'stopped'} |
 *   {type: 'meta', meta?: object}
 * )} AgentEvent
 */

/**
 * @typedef {Object} AgentOptions
 * @property {string} prompt
 * @property {string} cwd
 * @property {string} [artifactOutput] Additional writable folder assigned by StasiunAI.
 * @property {string} [model]
 * @property {string} [pinnedModel] Exact Claude model for a resumed session whose alias may have moved.
 * @property {Partial<Record<'low'|'medium'|'high'|'max', string>>} [modelVariants]
 * @property {'low'|'medium'|'high'|'max'} [effort]
 * @property {'read-only'|'workspace-write'|'ask'|'full'|'read'|'edit'} [permission] "full" is retired and runs as "edit".
 * @property {string} [sessionId]
 * @property {Array<{name:string,target:string,args:string[],enabled:boolean}>} [mcpServers]
 * @property {boolean} [interactiveRpc] Run a single approval-aware RPC turn.
 * @property {boolean} [minimal] Disable tools and session persistence for lightweight internal tasks.
 * @property {string} [sessionKey] Persistent turn ID. On a host with `platform.sessions` the process is owned by the
 *   host under this ID, so it survives a closed UI and can be re-attached with `attachAgent`. Disables the warm pool.
 * @property {number} [fromSeq] First output sequence to replay when attaching.
 * @property {boolean} [keepAlive] Keep stream-json CLI process warm across turns of the same session.
 * @property {number} [warmIdleMs] Override idle timeout for warm processes (tests).
 * @property {(event: Extract<AgentEvent, {type: 'step'}>) => void} [onBackgroundStep] Update the original turn after it ends.
 * @property {import('../step-info.js').StepInfo['todos']} [planTasks]
 * @property {boolean} [networkAccess] User-approved network access for this turn only.
 * @property {boolean} [remote]
 * @property {boolean} [sideChat] Fork the session for a side question without persisting it.
 * @property {boolean} [protectWrites] Keep writes inside the working folder.
 * @property {string} [project]
 * @property {AbortSignal} [signal]
 * @property {string} [command] Absolute path to Claude, Antigravity, or Bun.
 * @property {string} [codexPath] Absolute path to the Codex JavaScript launcher.
 * @property {string} [bunPath] Alternate absolute Bun path for Codex.
 * @property {(send: ((text: string, id: string) => boolean) | null) => void} [onInput] Streaming-input agents
 *   hand over a function that adds a user message to the running turn; null once input has closed.
 * @property {(respond: ((requestId: string, allow: boolean, message?: string) => boolean) | null) => void} [onApproval]
 *   Interactive permission: the agent registers the function that answers the CLI's permission
 *   prompt (allow or deny); null once the turn ends. Without it, prompts are denied immediately.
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

/**
 * Map a stored permission to an adapter preset. Plan is read-only and Auto edits inside the folder.
 * The retired "full" preset runs as Auto, so old settings never grant full access.
 * @param {string} [permission]
 * @returns {'read' | 'edit' | 'ask'}
 */
export function permissionPreset(permission = 'workspace-write') {
  if (permission === 'read-only' || permission === 'read') return 'read';
  if (permission === 'workspace-write' || permission === 'edit' || permission === 'full') return 'edit';
  if (permission === 'ask') return 'ask';
  throw Object.assign(new Error(`Preset izin tidak dikenal: ${permission}`), { code: 'EINVAL' });
}

/**
 * Whether a Claude turn keeps a channel for permission prompts. Auto needs one too: the CLI's own
 * safety guard asks even under bypassPermissions, and without a channel it denies on its own.
 * @param {AgentOptions} opts
 */
export function claudeAsks(opts) {
  return permissionPreset(opts.permission) !== 'read' && !opts.minimal && Boolean(opts.onApproval);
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

function stripEncodedPayload(text) {
  return text.replace(/data:[\w.+/-]+;base64,[A-Za-z0-9+/_=-]+|[A-Za-z0-9+/_=-]{512,}/g, '[payload disembunyikan]');
}

export function limitStepDetail(kind, text) {
  if (!['tool', 'command', 'file'].includes(kind)) return text;
  text = stripEncodedPayload(text);
  const limit = 16_384;
  const suffix = '\n… (keluaran dipotong)';
  return text.length > limit
    ? text.slice(0, limit - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix : text;
}

/** @param {import('../step-info.js').StepInfo} [info] Structured metadata (path, diff, command, todos).
 * @param {any} [state]
 * @returns {Extract<AgentEvent, {type: 'step'}>} */
export function step(kind, title, detail = '', state = 'done', info = undefined) {
  const toolOutput = ['tool', 'command', 'file'].includes(kind);
  const text = toolOutput && detail && typeof detail === 'object'
    ? JSON.stringify(detail, function (key, value) {
      if (typeof value !== 'string') return value;
      if (key === 'data' && this.type === 'base64') return '[payload disembunyikan]';
      return stripEncodedPayload(value);
    })
    : asText(detail);
  /** @type {Extract<AgentEvent, {type: 'step'}>} */
  const event = { type: 'step', kind, title: asText(title), detail: limitStepDetail(kind, text), state };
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

/** @returns {Extract<AgentEvent, {type: 'text'}>[]} */
export function snapshotDelta(snapshots, key, text) {
  if (typeof text !== 'string' || !text) return [];
  const previous = snapshots.get(key) ?? '';
  const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
  snapshots.set(key, text);
  return delta ? [{ type: 'text', delta }] : [];
}

/** @returns {Extract<AgentEvent, {type: 'session'}>[]} */
export function sessionEvent(state, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId === state.sessionId) return [];
  state.sessionId = sessionId;
  return [{ type: 'session', sessionId }];
}

/** @param {any} usage
 * @param {{inputIncludesCache?: boolean, contextTokens?: number, contextWindow?: number}} [options]
 * @returns {Extract<AgentEvent, {type: 'usage'}>[]} */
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
  const cacheWriteTokens = Number.isFinite(rawCacheWrite) && rawCacheWrite >= 0 ? rawCacheWrite : undefined;
  const cacheReadTokens = Number.isFinite(rawCacheRead) && rawCacheRead >= 0 ? rawCacheRead : undefined;
  const thinkingTokens = Number.isFinite(rawThinking) && rawThinking > 0 ? rawThinking : 0;
  const baseInput = Number.isFinite(rawInput) ? rawInput : 0;
  const inputTokens = inputIncludesCache ? baseInput : baseInput + (cacheWriteTokens ?? 0) + (cacheReadTokens ?? 0);
  const outputTokens = Number.isFinite(rawOutput) ? rawOutput : 0;
  const ctxTok = Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : 0;
  const ctxWin = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
  return [{
    type: 'usage',
    inputTokens,
    outputTokens,
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(thinkingTokens > 0 ? { thinkingTokens } : {}),
    ...(ctxTok > 0 ? { contextTokens: ctxTok } : {}),
    ...(ctxWin > 0 ? { contextWindow: ctxWin } : {}),
  }];
}

export function pickUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputTokens = Number(usage.inputTokens ?? 0);
  const outputTokens = Number(usage.outputTokens ?? 0);
  const { cacheWriteTokens, cacheReadTokens } = usage;
  const thinkingTokens = Number(usage.thinkingTokens ?? 0);
  const contextTokens = Number(usage.contextTokens ?? 0);
  const contextWindow = Number(usage.contextWindow ?? 0);
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    ...(Number.isFinite(cacheWriteTokens) && cacheWriteTokens >= 0 ? { cacheWriteTokens } : {}),
    ...(Number.isFinite(cacheReadTokens) && cacheReadTokens >= 0 ? { cacheReadTokens } : {}),
    ...(Number.isFinite(thinkingTokens) && thinkingTokens > 0 ? { thinkingTokens } : {}),
    ...(Number.isFinite(contextTokens) && contextTokens > 0 ? { contextTokens } : {}),
    ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(usage.usageScope === 'turn' || usage.usageScope === 'session' ? { usageScope: usage.usageScope } : {}),
  };
}

/** @returns {Extract<AgentEvent, {type: 'limit'}>} */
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

const TOOL_TITLES = {
  bash: 'Bash', shell: 'Bash', terminal: 'Bash', run_command: 'Bash', execute_command: 'Bash',
  read: 'Read', read_file: 'Read', view_file: 'Read',
  write: 'Write', write_file: 'Write', write_to_file: 'Write',
  edit: 'Edit', edit_file: 'Edit', multiedit: 'Edit',
  glob: 'Glob', grep: 'Grep', ls: 'LS',
  websearch: 'WebSearch', web_search: 'WebSearch', webfetch: 'WebFetch', web_fetch: 'WebFetch',
  todowrite: 'TodoWrite', todo_write: 'TodoWrite', taskcreate: 'TaskCreate', taskupdate: 'TaskUpdate',
  task: 'Task', agent: 'Agent',
};

function titleWord(word) {
  return word ? word[0].toUpperCase() + word.slice(1) : '';
}

function humanizeToolSegment(text) {
  return text.split(/[_\-\s]+/).filter(Boolean).map(titleWord).join(' ');
}

/**
 * Display label for a tool name. Known CLI names keep their familiar labels, and
 * MCP tools such as `mcp__github__create_issue` become "Github · Create Issue".
 * @param {string} name
 * @returns {string}
 */
export function toolLabel(name) {
  const raw = typeof name === 'string' ? name.trim() : '';
  if (!raw) return '';
  if (raw.includes('__')) {
    const parts = raw.split('__').filter(Boolean);
    if (parts[0].toLowerCase() === 'mcp') parts.shift();
    if (parts.length) return parts.map(humanizeToolSegment).join(' · ');
  }
  return TOOL_TITLES[raw.toLowerCase()] ?? raw;
}

const WRITE_TOOLS = /^(write|edit|multiedit|notebookedit|apply_patch|patch|file_change|create|delete|write_to_file|replace_file_content|multi_replace_file_content)$/i;

/** Whether a tool name writes or changes files. @param {string} name */
export function isWriteTool(name) {
  return WRITE_TOOLS.test(typeof name === 'string' ? name : '');
}

/**
 * A tool call that the CLI itself reports as refused by its permission policy.
 * @param {{tool?: unknown, path?: unknown, write?: boolean, key?: unknown}} denial
 */
export function deniedEvent({ tool, path, write, key }) {
  const name = typeof tool === 'string' && tool.trim() ? tool.trim() : 'Alat';
  /** @type {Extract<AgentEvent, {type: 'denied'}>} */
  const event = { type: 'denied', tool: name, write: write ?? WRITE_TOOLS.test(name) };
  if (typeof path === 'string' && path) event.path = path;
  if (typeof key === 'string' && key) event.key = key;
  return event;
}

export function quotaError(code, message) {
  return /\b429\b|rate[ _-]*limit|usage[ _-]*limit|quota|resource[ _-]*exhausted|too many requests/i
    .test(`${code} ${message}`);
}

/** @returns {AgentEvent[]} */
export function failureEvents(agent, source, fallback = 'ECLI') {
  const details = source?.message ?? source?.detail ?? source?.error
    ?? (typeof source === 'string' ? source : '');
  const message = (Array.isArray(details) ? details.map(asText).join('\n') : asText(details))
    || 'Agen gagal menjalankan permintaan.';
  const code = isMissingSessionError(agent, message) ? MISSING_SESSION_CODE
    : asText(source?.code ?? source?.error_code ?? source?.status ?? fallback);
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
const prewarmingKeys = new WeakMap();

/**
 * Spawn an idle stream-json process ahead of the next turn so CLI boot finishes before the user sends.
 * Never writes a prompt to stdin, so it consumes no model quota.
 * @param {Platform} platform @param {AgentOptions} opts @param {string} agent
 * @param {(platform: Platform, opts: any) => Promise<[string, string[]]>} buildCommand
 * @param {(line: string, state: object) => any[]} parseLine
 * @returns {Promise<boolean>}
 */
export async function prewarmAgent(platform, opts, agent, buildCommand, parseLine) {
  if (!platform?.proc?.spawn || /** @type {HostPlatform} */ (platform).sessions) return false;
  if (opts.minimal || opts.networkAccess || opts.sideChat || opts.mcpServers?.length) return false;
  if (permissionPreset(opts.permission) === 'ask') return false;
  // The chat turn that takes this process over can answer prompts, so it must start with the channel.
  if (agent === 'claude') opts = { ...opts, onApproval: () => {} };
  if ((activeAgents.get(platform) ?? 0) >= MAX_ACTIVE_AGENTS - 1) return false;
  const cwd = await workingDirectory(platform, opts.cwd);
  const poolKey = warmPoolKey(agent, cwd, opts);
  const inFlight = prewarmingKeys.get(platform) ?? new Set();
  prewarmingKeys.set(platform, inFlight);
  if (inFlight.has(poolKey) || hasWarmEntry(platform, poolKey, opts.sessionId)) return false;
  inFlight.add(poolKey);
  try {
    closeWarmProcesses(platform, entry => entry.prewarmed && entry.key !== poolKey);
    const [cmd, args] = await buildCommand(platform, { ...opts, cwd, prompt: '' });
    if (hasWarmEntry(platform, poolKey, opts.sessionId)) return false;
    const handle = platform.proc.spawn(absoluteCommand(cmd), args, { cwd });
    const entry = createWarmEntry(platform, handle, agent, poolKey, opts.sessionId ?? null);
    parkPrewarmEntry(platform, entry, parseLine, opts.warmIdleMs ?? DEFAULT_PREWARM_IDLE_MS);
    return true;
  } catch {
    return false;
  } finally {
    inFlight.delete(poolKey);
  }
}

/**
 * Restore what a resumed Claude session needs to keep its checklist correct: the session ID and the
 * tasks created in earlier turns. Used by both a fresh turn and a replay after reload.
 * @param {any} state @param {string} agent @param {AgentOptions} opts
 */
function seedClaudeContext(state, agent, opts) {
  if (agent !== 'claude' || !opts.sessionId) return;
  state.resumedSessionId = opts.sessionId;
  state.planTasks = new Map((opts.planTasks ?? []).filter(task => task.taskId)
    .map(task => [task.taskId, { ...task }]));
}

/**
 * Re-attach to a turn owned by the host: replay its buffered output from `opts.fromSeq`, then follow it live.
 * Never spawns. A turn the host no longer knows ends as an error so the user decides whether to retry.
 * @param {Platform} platform @param {AgentOptions} opts @param {string} agent
 * @param {(line: string, state: object) => any[]} parseLine
 * @returns {AsyncIterable<AgentEvent>}
 */
export async function* attachAgent(platform, opts, agent, parseLine) {
  if (!opts.sessionKey || !/** @type {HostPlatform} */ (platform).sessions) {
    yield { type: 'error', code: 'ENOSYS', message: 'Host ini tidak menyimpan giliran setelah jendela ditutup.' };
    yield { type: 'done', status: 'error' };
    return;
  }
  const handle = /** @type {HostPlatform} */ (platform).sessions.attach(opts.sessionKey, opts.fromSeq ?? 0);
  const meta = await handle.attached;
  if (!meta) {
    yield { type: 'error', code: 'ESRCH', message: 'Giliran ini sudah tidak ada di host. Jalankan ulang bila perlu.' };
    yield { type: 'done', status: 'error' };
    return;
  }
  const state = {};
  if (opts.permission && permissionPreset(opts.permission) === 'read') state.readOnly = true;
  // The replay starts at the first buffered line, so the plan carried over from earlier turns must be restored.
  seedClaudeContext(state, agent, opts);
  if (meta.truncated) yield { type: 'info', message: 'Sebagian keluaran awal sudah terpotong dari buffer host.' };
  if (meta.interactive) {
    yield* interactiveEvents(handle, agent, opts, () => {});
    return;
  }
  // A Claude process keeps stdin open after its final result; a live turn closes it there, so a replay must too.
  let closed = false;
  const closeInput = agent === 'claude' ? () => {
    if (closed) return;
    closed = true;
    opts.onApproval?.(null);
    void Promise.resolve().then(() => handle.end()).catch(() => {});
  } : null;
  if (agent === 'claude' && claudeAsks(opts)) {
    bindClaudeControl(state, opts, data => handle.write(data), () => closed, closeInput);
  }
  yield* processEvents(handle, agent, parseLine, opts, () => {}, state, closeInput);
}

function interactiveEvents(handle, agent, opts, release) {
  const pending = new Set();
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    pending.clear();
    opts.onApproval?.(null);
  };
  const answer = (id, allow) => {
    if (!open || opts.signal?.aborted || !pending.delete(id)) return false;
    void handle.write(JSON.stringify({ id, allow: allow === true })).catch(() => {
      if (open) void handle.kill('SIGTERM').catch(() => {});
    });
    return true;
  };
  opts.onApproval?.(answer);
  const parse = line => {
    const event = parseRecord(line);
    if (!event) return [];
    if (event.type === 'approval') {
      pending.add(event.id);
      if (!opts.onApproval) { answer(event.id, false); return []; }
    }
    if (event.type === 'approval-resolved') pending.delete(event.id);
    return [event];
  };
  return processEvents(handle, agent, parse, opts, () => { close(); release(); }, {}, close);
}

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

/**
 * @param {Platform} platform
 * @param {AgentOptions} opts
 * @param {string} agent
 * @param {(platform: Platform, opts: any) => Promise<any>} buildCommand
 * @param {(line: string, state: any) => any[]} parseLine
 * @param {any} [stdin]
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
  const rpc = opts.interactiveRpc;
  const isStreamInput = stdin !== null && typeof stdin === 'object';
  const persistent = Boolean(opts.sessionKey && /** @type {HostPlatform} */ (platform).sessions);
  const useWarm = Boolean(opts.keepAlive && isStreamInput && !opts.minimal && !opts.networkAccess && !opts.sideChat && !persistent);
  try {
    if (opts.remote && agent !== 'agy') {
      throw Object.assign(new Error('Mode remote hanya tersedia untuk Antigravity.'), { code: 'ENOSYS' });
    }
    const cwd = await workingDirectory(platform, opts.cwd);
    if (opts.mcpServers?.length && opts.sessionId) {
      closeWarmProcesses(platform, entry => entry.agent === agent && entry.sessionId === opts.sessionId && !entry.background.size);
    }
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
      const interactive = rpc ? interactiveOptions(agent, opts, cwd) : null;
      handle = persistent
        ? /** @type {HostPlatform} */ (platform).sessions.start(opts.sessionKey, absoluteCommand(cmd), args, interactive ? { cwd, interactive }
          : agent === 'claude' && claudeAsks(opts) ? { cwd, claudeControl: true } : { cwd })
        : platform.proc.spawn(absoluteCommand(cmd), args, { cwd });
      if (interactive && !persistent) handle = interactiveProcess(handle, interactive);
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
  if (rpc) {
    yield* interactiveEvents(handle, agent, opts, release);
    return;
  }
  // Only a turn whose host answers permission prompts may ask; the rest deny so the CLI never waits.
  state.interactive = Boolean(opts.onApproval) && !opts.minimal;
  seedClaudeContext(state, agent, opts);
  if (warmEntry) {
    yield* runWarmTurn(platform, warmEntry, parseLine, opts, release, state, stdin);
    return;
  }
  if (isStreamInput) {
    yield* streamingTurn(handle, agent, parseLine, opts, release, state, stdin);
    return;
  }
  // Codex one-shot stdin is already closed, so its final answer can be released while subtasks keep running.
  const onResult = agent === 'codex' ? () => {} : null;
  const events = processEvents(handle, agent, parseLine, opts, release, state, onResult);
  void (async () => {
    try {
      if (stdin !== undefined) await handle.write(stdin);
    } finally {
      await handle.end();
    }
  })().catch(() => {});
  yield* events;
}
