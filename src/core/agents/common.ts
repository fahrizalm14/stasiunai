import { bindClaudeControl } from './claude-control.js';
import type { KillSignal, ProcessHandle } from '../../platform/contract.js';
import type { HostPlatform, SessionHandle } from '../../platform/sessions.js';
import type { SessionMeta } from '../../platform/session-sync.js';
import type { AgentEvent, AgentId, StepEvent, StepInfo } from '../types.js';
import { finite, numeric, isRecord, record, type CliRecord } from './cli-data.js';
import type { ParseLine, StreamState } from './stream-state.js';

import { interactiveProcess, interactiveOptions } from './interactive-process.js';
import {
  closeWarmProcesses, createWarmEntry, DEFAULT_PREWARM_IDLE_MS, hasWarmEntry, parkPrewarmEntry, runWarmTurn,
  takeWarmEntry, warmPoolKey,
} from './warm-pool.js';
import { processEvents, streamingTurn } from './process-stream.js';
import { isMissingSessionError, MISSING_SESSION_CODE } from './missing-session.js';
import {
  CLI_AUTH_CODE, CLI_BROKEN_CODE, CWD_MISSING_CODE, isCliAuthError, isCliBrokenError,
  sanitizeErrorMessage,
} from './turn-errors.js';

export type { Platform, ProcessHandle } from '../../platform/contract.js';
export type { HostPlatform } from '../../platform/sessions.js';
export type { AgentEvent, StepEvent, StepInfo } from '../types.js';

export interface AgentOptions {
  prompt: string;
  cwd: string;
  additionalDirs?: string[];
  artifactOutput?: string;
  model?: string;
  pinnedModel?: string;
  modelVariants?: Partial<Record<'low'|'medium'|'high'|'max', string>>;
  effort?: string;
  permission?: 'read-only'|'workspace-write'|'ask'|'full'|'read'|'edit';
  sessionId?: string;
  mcpServers?: Array<{name:string,target:string,args:string[],enabled:boolean}>;
  interactiveRpc?: boolean;
  minimal?: boolean;
  sessionKey?: string;
  sessionMeta?: SessionMeta;
  fromSeq?: number;
  keepAlive?: boolean;
  warmIdleMs?: number;
  onBackgroundStep?: (event: AgentEvent) => void;
  planTasks?: StepInfo['todos'];
  networkAccess?: boolean;
  remote?: boolean;
  sideChat?: boolean;
  protectWrites?: boolean;
  project?: string;
  signal?: AbortSignal;
  command?: string;
  codexPath?: string;
  bunPath?: string;
  onInput?: (send: ((text: string, id: string) => boolean) | null) => void;
  onApproval?: (respond: ((requestId: string, allow: boolean, message?: string) => boolean) | null) => void;
  mcpAccess?: boolean;
}

export type StreamInput = { initial: string; encode: (text: string) => string };

export function lineBuffer() {
  let pending = '';
  return {
    push(chunk: string) {
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      return lines.map(line => line.replace(/\r$/, ''));
    },
    flush() {
      const line = pending;
      pending = '';
      return line ? [line.replace(/\r$/, '')] : [];
    },
  };
}

export function absoluteCommand(path: unknown) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw Object.assign(new Error('Path perintah harus absolut.'), { code: 'EINVAL' });
  }
  return path;
}

async function workingDirectory(platform: HostPlatform, cwd?: string) {
  if (cwd?.startsWith('/')) return cwd;
  const home = await platform.fs.home();
  if (!cwd || cwd === '~') return home;
  return home + '/' + (cwd.startsWith('~/') ? cwd.slice(2) : cwd);
}

/**
 * Map a stored permission to an adapter preset. Plan is read-only and Auto edits inside the folder.
 * The retired "full" preset runs as Auto, so old settings never grant full access.
 */
export function permissionPreset(permission = 'workspace-write'): 'read' | 'edit' | 'ask' {
  if (permission === 'read-only' || permission === 'read') return 'read';
  if (permission === 'workspace-write' || permission === 'edit' || permission === 'full') return 'edit';
  if (permission === 'ask') return 'ask';
  throw Object.assign(new Error(`Preset izin tidak dikenal: ${permission}`), { code: 'EINVAL' });
}

/**
 * Whether a Claude turn keeps a channel for permission prompts. Auto needs one too: the CLI's own
 * safety guard asks even under bypassPermissions, and without a channel it denies on its own.
 */
export function claudeAsks(opts: Pick<AgentOptions, 'permission' | 'minimal' | 'onApproval'>) {
  return permissionPreset(opts.permission) !== 'read' && !opts.minimal && Boolean(opts.onApproval);
}

type ParsedRecord = CliRecord & { response?: CliRecord };

export function parseRecord(line: string): ParsedRecord | null {
  try {
    const value: unknown = JSON.parse(line);
    if (!isRecord(value)) return null;
    if (value.type !== 'control_response') return value;
    return { ...value, response: isRecord(value.response) ? value.response : undefined };
  } catch {
    return null;
  }
}

export function asText(value: unknown): string {
  if (value == null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '';
}

function stripEncodedPayload(text: string) {
  return text.replace(/data:[\w.+/-]+;base64,[A-Za-z0-9+/_=-]+|[A-Za-z0-9+/_=-]{512,}/g, '[payload disembunyikan]');
}

export function limitStepDetail(kind: StepEvent['kind'], text: string) {
  if (!['tool', 'command', 'file'].includes(kind)) return text;
  text = stripEncodedPayload(text);
  const limit = 16_384;
  const suffix = '\n… (keluaran dipotong)';
  return text.length > limit
    ? text.slice(0, limit - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix : text;
}

export function step(kind: StepEvent['kind'], title: unknown, detail: unknown = '', state: StepEvent['state'] = 'done', info?: StepInfo): StepEvent {
  const toolOutput = ['tool', 'command', 'file'].includes(kind);
  const text = toolOutput && detail && typeof detail === 'object'
    ? JSON.stringify(detail, function (this: unknown, key: string, value: unknown) {
      if (typeof value !== 'string') return value;
      if (key === 'data' && record(this).type === 'base64') return '[payload disembunyikan]';
      return stripEncodedPayload(value);
    })
    : asText(detail);

  const event: StepEvent = { type: 'step', kind, title: asText(title), detail: limitStepDetail(kind, text), state };
  return info ? { ...event, info } : event;
}

export function unknownStep(record: unknown) {
  return step('tool', 'Aktivitas agen', record);
}

export function stepState(value: unknown, fallback: StepEvent['state'] = 'done'): StepEvent['state'] {
  const status = typeof value === 'string' ? value.toLowerCase() : '';
  if (/fail|error|cancel|denied|reject/.test(status)) return 'error';
  if (/active|running|progress|start|pending|queued/.test(status)) return 'running';
  if (/done|success|complet|finish/.test(status)) return 'done';
  return fallback;
}

export function snapshotDelta<Key>(snapshots: Map<Key, string>, key: Key, text: unknown): Extract<AgentEvent, { type: 'text' }>[] {
  if (typeof text !== 'string' || !text) return [];
  const previous = snapshots.get(key) ?? '';
  const delta = text.startsWith(previous) ? text.slice(previous.length) : text;
  snapshots.set(key, text);
  return delta ? [{ type: 'text', delta }] : [];
}

export function sessionEvent(state: StreamState, sessionId: unknown): Extract<AgentEvent, { type: 'session' }>[] {
  if (typeof sessionId !== 'string' || !sessionId || sessionId === state.sessionId) return [];
  state.sessionId = sessionId;
  return [{ type: 'session', sessionId }];
}

export function usageEvent(value: unknown, { inputIncludesCache = true, contextTokens, contextWindow }:
  { inputIncludesCache?: boolean; contextTokens?: number; contextWindow?: number } = {}): Extract<AgentEvent, { type: 'usage' }>[] {
  const usage = record(value);
  const rawInput = usage?.input_tokens ?? usage?.inputTokens ?? usage?.prompt_tokens;
  const rawOutput = usage?.output_tokens ?? usage?.outputTokens ?? usage?.completion_tokens;
  const rawCacheWrite = usage?.cache_creation_input_tokens ?? usage?.cache_write_input_tokens
    ?? usage?.cache_write_tokens ?? usage?.cacheWriteTokens;
  const rawCacheRead = usage?.cache_read_input_tokens ?? usage?.cached_input_tokens
    ?? usage?.cache_read_tokens ?? usage?.cacheReadTokens;
  const rawThinking = usage?.thinking_tokens ?? usage?.reasoning_output_tokens
    ?? record(usage.output_tokens_details).thinking_tokens ?? usage?.thinkingTokens;
  if (typeof rawInput !== 'number' && typeof rawOutput !== 'number'
    && typeof rawCacheWrite !== 'number' && typeof rawCacheRead !== 'number') return [];
  const cacheWriteTokens = finite(rawCacheWrite) && rawCacheWrite >= 0 ? rawCacheWrite : undefined;
  const cacheReadTokens = finite(rawCacheRead) && rawCacheRead >= 0 ? rawCacheRead : undefined;
  const thinkingTokens = finite(rawThinking) && rawThinking > 0 ? rawThinking : 0;
  const baseInput = finite(rawInput) ? rawInput : 0;
  const inputTokens = inputIncludesCache ? baseInput : baseInput + (cacheWriteTokens ?? 0) + (cacheReadTokens ?? 0);
  const outputTokens = finite(rawOutput) ? rawOutput : 0;
  const ctxTok = finite(contextTokens) && contextTokens > 0 ? contextTokens : 0;
  const ctxWin = finite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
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

export function pickUsage(value: unknown): Omit<Extract<AgentEvent, { type: 'usage' }>, 'type'> | null {
  if (!isRecord(value)) return null;
  const usage = value;
  const inputTokens = numeric(usage.inputTokens ?? 0);
  const outputTokens = numeric(usage.outputTokens ?? 0);
  const { cacheWriteTokens, cacheReadTokens } = usage;
  const thinkingTokens = numeric(usage.thinkingTokens ?? 0);
  const contextTokens = numeric(usage.contextTokens ?? 0);
  const contextWindow = numeric(usage.contextWindow ?? 0);
  return {
    inputTokens: finite(inputTokens) ? inputTokens : 0,
    outputTokens: finite(outputTokens) ? outputTokens : 0,
    ...(finite(cacheWriteTokens) && cacheWriteTokens >= 0 ? { cacheWriteTokens } : {}),
    ...(finite(cacheReadTokens) && cacheReadTokens >= 0 ? { cacheReadTokens } : {}),
    ...(finite(thinkingTokens) && thinkingTokens > 0 ? { thinkingTokens } : {}),
    ...(finite(contextTokens) && contextTokens > 0 ? { contextTokens } : {}),
    ...(finite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(usage.usageScope === 'turn' || usage.usageScope === 'session' ? { usageScope: usage.usageScope } : {}),
  };
}

export function limitEvent(agent: AgentId, value?: unknown): Extract<AgentEvent, { type: 'limit' }> {
  const info = record(value);
  const reset = info.resetsAt ?? info.resets_at ?? info.reset_at;
  const numeric = typeof reset === 'string' && reset.trim() ? Number(reset) : reset;
  const milliseconds = finite(numeric) ? (numeric > 1e12 ? numeric : numeric * 1000)
    : typeof reset === 'string' ? Date.parse(reset) : NaN;
  const date = new Date(milliseconds);
  const utilization = info.utilization ?? (finite(info.used_percent) ? info.used_percent / 100 : null);
  return {
    type: 'limit', agent,
    resetsAt: finite(date.getTime()) ? date.toISOString() : null,
    utilization: finite(utilization) ? utilization : null,
    status: typeof info.status === 'string' ? info.status.toLowerCase() : null,
  };
}

const TOOL_TITLES: Record<string, string> = {
  bash: 'Bash', shell: 'Bash', terminal: 'Bash', run_command: 'Bash', execute_command: 'Bash',
  read: 'Read', read_file: 'Read', view_file: 'Read',
  write: 'Write', write_file: 'Write', write_to_file: 'Write',
  edit: 'Edit', edit_file: 'Edit', multiedit: 'Edit',
  glob: 'Glob', grep: 'Grep', ls: 'LS',
  websearch: 'WebSearch', web_search: 'WebSearch', webfetch: 'WebFetch', web_fetch: 'WebFetch',
  todowrite: 'TodoWrite', todo_write: 'TodoWrite', taskcreate: 'TaskCreate', taskupdate: 'TaskUpdate',
  task: 'Task', agent: 'Agent',
};

function titleWord(word: string) {
  return word ? word[0].toUpperCase() + word.slice(1) : '';
}

function humanizeToolSegment(text: string) {
  return text.split(/[_\-\s]+/).filter(Boolean).map(titleWord).join(' ');
}

/**
 * Display label for a tool name. Known CLI names keep their familiar labels, and
 * MCP tools such as `mcp__github__create_issue` become "Github · Create Issue".
 */
export function toolLabel(name: unknown) {
  const raw = typeof name === 'string' ? name.trim() : '';
  if (!raw) return '';
  if (raw.includes('__')) {
    const parts = raw.split('__').filter(Boolean);
    if (parts[0]?.toLowerCase() === 'mcp') parts.shift();
    if (parts.length) return parts.map(humanizeToolSegment).join(' · ');
  }
  return TOOL_TITLES[raw.toLowerCase()] ?? raw;
}

const WRITE_TOOLS = /^(write|edit|multiedit|notebookedit|apply_patch|patch|file_change|create|delete|write_to_file|replace_file_content|multi_replace_file_content)$/i;

/** Whether a tool name writes or changes files. */
export function isWriteTool(name: unknown) {
  return WRITE_TOOLS.test(typeof name === 'string' ? name : '');
}

/**
 * A tool call that the CLI itself reports as refused by its permission policy.
 */
export function deniedEvent({ tool, path, write, key }: {
  tool?: unknown; path?: unknown; write?: boolean; key?: unknown;
}): Extract<AgentEvent, { type: 'denied' }> {
  const name = typeof tool === 'string' && tool.trim() ? tool.trim() : 'Alat';

  const event: Extract<AgentEvent, { type: 'denied' }> = { type: 'denied', tool: name, write: write ?? WRITE_TOOLS.test(name) };
  if (typeof path === 'string' && path) event.path = path;
  if (typeof key === 'string' && key) event.key = key;
  return event;
}

export function quotaError(code: unknown, message: unknown) {
  return /\b429\b|rate[ _-]*limit|usage[ _-]*limit|quota|resource[ _-]*exhausted|too many requests/i
    .test(`${code} ${message}`);
}

export function failureEvents(agent: AgentId, value: unknown, fallback = 'ECLI'): AgentEvent[] {
  const source = record(value);
  const details = source?.message ?? source?.detail ?? source?.error
    ?? (typeof value === 'string' ? value : '');
  const rawMessage = (Array.isArray(details) ? details.map(asText).join('\n') : asText(details))
    || 'Agen gagal menjalankan permintaan.';
  const rawCode = asText(source?.code ?? source?.error_code ?? source?.status ?? fallback);
  const message = sanitizeErrorMessage(rawMessage);
  const code = isMissingSessionError(agent, rawMessage) ? MISSING_SESSION_CODE
    : isCliAuthError(agent, rawCode, rawMessage) ? CLI_AUTH_CODE
      : rawCode;
  const reset = rawMessage.match(/\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/i)?.[0];
  const info = { ...source, status: 'blocked', resetsAt: source?.resetsAt ?? source?.resets_at ?? source?.reset_at ?? reset };
  const limit = quotaError(code, rawMessage) ? [limitEvent(agent, info)] : [];
  return [...limit, { type: 'error', code, message }];
}

/** Classify a process-level spawn/exec error into normalized agent failure events. */
export function processFailureEvents(agent: AgentId, error: unknown, fallback = 'ECLI'): AgentEvent[] {
  const source = record(error);
  const rawCode = asText(source?.code ?? '');
  const rawMessage = asText(source?.message ?? (typeof error === 'string' ? error : ''));
  if (isCliBrokenError(rawCode, rawMessage)) {
    return [{
      type: 'error',
      code: CLI_BROKEN_CODE,
      message: 'File CLI tidak dapat dijalankan. Pasang ulang CLI lalu coba lagi.',
    }];
  }
  return failureEvents(agent, error, fallback);
}

export function terminalStatus(status: unknown) {
  return typeof status === 'string' && /^(?:interrupted|stopped|cancel(?:l)?ed|aborted)$/i.test(status)
    ? 'stopped' : 'error';
}

export const STOP_GRACE_MS = 5_000;
const STOP_CONFIRM_MS = 1_000;
const MAX_ACTIVE_AGENTS = 8;
const activeAgents = new WeakMap<HostPlatform, number>();
type BuildCommand = (platform: HostPlatform, opts: AgentOptions) => Promise<[string, string[]]>;
type StreamHandle = ProcessHandle | SessionHandle;
const prewarmingKeys = new WeakMap<HostPlatform, Set<string>>();

/**
 * Spawn an idle stream-json process ahead of the next turn so CLI boot finishes before the user sends.
 * Never writes a prompt to stdin, so it consumes no model quota.
 */
export async function prewarmAgent(platform: HostPlatform, opts: AgentOptions, agent: AgentId, buildCommand: BuildCommand, parseLine: ParseLine) {
  if (!platform?.proc?.spawn || platform.sessions) return false;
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
    closeWarmProcesses(platform, entry => Boolean(entry.prewarmed) && entry.key !== poolKey);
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
 */
function seedClaudeContext(state: StreamState, agent: AgentId, opts: AgentOptions) {
  if (agent !== 'claude' || !opts.sessionId) return;
  state.resumedSessionId = opts.sessionId;
  state.planTasks = new Map((opts.planTasks ?? []).flatMap(task => task.taskId ? [[task.taskId, { ...task }]] : []));
}

/**
 * Re-attach to a turn owned by the host: replay its buffered output from `opts.fromSeq`, then follow it live.
 * Never spawns. A turn the host no longer knows ends as an error so the user decides whether to retry.
 */
export async function* attachAgent(platform: HostPlatform, opts: AgentOptions, agent: AgentId, parseLine: ParseLine): AsyncIterable<AgentEvent> {
  if (!opts.sessionKey || !platform.sessions) {
    yield { type: 'error', code: 'ENOSYS', message: 'Host ini tidak menyimpan giliran setelah jendela ditutup.' };
    yield { type: 'done', status: 'error' };
    return;
  }
  const handle = platform.sessions.attach(opts.sessionKey, opts.fromSeq ?? 0);
  const meta = await handle.attached;
  if (!meta) {
    yield { type: 'error', code: 'ESRCH', message: 'Giliran ini sudah tidak ada di host. Jalankan ulang bila perlu.' };
    yield { type: 'done', status: 'error' };
    return;
  }
  const state: StreamState = {};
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

function interactiveEvents(handle: StreamHandle, agent: AgentId, opts: AgentOptions, release: () => void) {
  const pending = new Set<string>();
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    pending.clear();
    opts.onApproval?.(null);
  };
  const answer = (id: string, allow: boolean) => {
    if (!open || opts.signal?.aborted || !pending.delete(id)) return false;
    void handle.write(JSON.stringify({ id, allow: allow === true })).catch(() => {
      if (open) void handle.kill('SIGTERM').catch(() => {});
    });
    return true;
  };
  opts.onApproval?.(answer);
  const parse: ParseLine = line => {
    const event = parseRecord(line);
    if (!event) return [];
    if (event.type === 'approval' && typeof event.id === 'string') {
      pending.add(event.id);
      if (!opts.onApproval) { answer(event.id, false); return []; }
    }
    if (event.type === 'approval-resolved' && typeof event.id === 'string') pending.delete(event.id);
    // The in-process RPC client and bridge replay serialize normalized AgentEvents.
    return [event as AgentEvent];
  };
  return processEvents(handle, agent, parse, opts, () => { close(); release(); }, {}, close);
}

/** Attach before output consumption so stopping also works while the iterator is paused. */
export function stopProcess(handle: Pick<ProcessHandle, 'kill'>, signal?: AbortSignal, graceMs = STOP_GRACE_MS, onTimeout?: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  let finished = false;
  const kill = (name: KillSignal) => Promise.resolve().then(() => handle.kill(name)).catch(() => {});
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

export async function* runAgent(platform: HostPlatform, opts: AgentOptions, agent: AgentId, buildCommand: BuildCommand, parseLine: ParseLine,
  stdin?: string | StreamInput): AsyncIterable<AgentEvent> {
  if (opts.signal?.aborted) {
    yield { type: 'done', status: 'stopped' };
    return;
  }
  let handle: StreamHandle | undefined;
  let warmEntry = null;
  let release: (() => void) | undefined;
  const rpc = opts.interactiveRpc;
  const isStreamInput = stdin !== null && typeof stdin === 'object';
  const sessions = opts.sessionKey ? platform.sessions : undefined;
  const useWarm = Boolean(opts.keepAlive && isStreamInput && !opts.minimal && !opts.networkAccess && !opts.sideChat && !sessions);
  try {
    if (opts.remote && agent !== 'agy') {
      throw Object.assign(new Error('Mode remote hanya tersedia untuk Antigravity.'), { code: 'ENOSYS' });
    }
    const cwd = await workingDirectory(platform, opts.cwd);
    // The demo platform uses made-up folders, so only a real host can tell that one is missing.
    if (platform.kind !== 'fake' && typeof platform.fs?.exists === 'function') {
      let exists = true;
      try {
        exists = await platform.fs.exists(cwd);
      } catch {
        exists = true;
      }
      if (!exists) {
        throw Object.assign(new Error(`Folder kerja tidak ditemukan: ${cwd}`), { code: CWD_MISSING_CODE });
      }
    }
    if (opts.mcpServers?.length && opts.sessionId) {
      closeWarmProcesses(platform, entry => entry.agent === agent && entry.sessionId === opts.sessionId && !entry.background.size);
    }
    const poolKey = useWarm ? warmPoolKey(agent, cwd, opts) : '';
    if (useWarm) warmEntry = takeWarmEntry(platform, poolKey, opts.sessionId);
    const command = warmEntry ? null : await buildCommand(platform, { ...opts, cwd });
    if (opts.signal?.aborted) {
      yield { type: 'done', status: 'stopped' };
      return;
    }
    const count = activeAgents.get(platform) ?? 0;
    if (count >= MAX_ACTIVE_AGENTS) {
      throw Object.assign(new Error('Delapan agen sedang berjalan.'), { code: 'EAGAIN' });
    }
    activeAgents.set(platform, count + 1);
    release = () => activeAgents.set(platform, (activeAgents.get(platform) ?? 1) - 1);
    if (command) {
      const [cmd, args] = command;
      const interactive = rpc && agent !== 'claude' ? interactiveOptions(agent, opts, cwd) : null;
      if (sessions && opts.sessionKey) {
        const meta = opts.sessionMeta ? { meta: opts.sessionMeta } : {};
        handle = sessions.start(opts.sessionKey, absoluteCommand(cmd), args, interactive ? { cwd, interactive, ...meta }
          : agent === 'claude' && claudeAsks(opts) ? { cwd, claudeControl: true, ...meta } : { cwd, ...meta });
      } else {
        const process = platform.proc.spawn(absoluteCommand(cmd), args, { cwd });
        handle = interactive ? interactiveProcess(process, interactive) : process;
        if (useWarm) warmEntry = createWarmEntry(platform, process, agent, poolKey, opts.sessionId ?? null);
      }
    }
  } catch (error) {
    release?.();
    if (!opts.signal?.aborted) yield* processFailureEvents(agent, error);
    yield { type: 'done', status: opts.signal?.aborted ? 'stopped' : 'error' };
    return;
  }
  const state: StreamState = {};
  if (opts.permission && permissionPreset(opts.permission) === 'read') state.readOnly = true;

  // Only a turn whose host answers permission prompts may ask; the rest deny so the CLI never waits.
  state.interactive = Boolean(opts.onApproval) && !opts.minimal;
  seedClaudeContext(state, agent, opts);
  if (warmEntry && isStreamInput) {
    yield* runWarmTurn(platform, warmEntry, parseLine, opts, release, state, stdin);
    return;
  }
  if (!handle) {
    release();
    yield { type: 'error', code: 'EPROTO', message: 'Proses agen tidak tersedia.' };
    yield { type: 'done', status: 'error' };
    return;
  }
  if (rpc) {
    yield* interactiveEvents(handle, agent, opts, release);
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
      if (typeof stdin === 'string') await handle.write(stdin);
    } finally {
      await handle.end();
    }
  })().catch(() => {});
  yield* events;
}
