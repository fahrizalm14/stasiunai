import { prCreationInfo } from './pr-output.js';
import type { AgentEvent, StepEvent } from '../types.js';
import type { AgentOptions, HostPlatform } from './common.js';
import type { ModelOptions } from './models.js';
import type { StreamState } from './stream-state.js';
import { array, finite, isRecord, record as object, records, text, type CliRecord } from './cli-data.js';
import type { ClaudeTool } from './stream-state.js';
import { serverConfig } from '../chat-extensions.js';
import {
  deniedEvent, failureEvents, isWriteTool, limitEvent, parseRecord, claudeAsks, permissionPreset, runAgent, attachAgent, sessionEvent,
  step, terminalStatus, toolLabel, unknownStep, usageEvent,
} from './common.js';
import { AUTO_COMPACT_TOKENS, compactStep, limitsContext } from './context-limit.js';
import { normalizeTodos, planStep } from './plan-step.js';
import { claudeStepInfo } from '../step-info.js';
import { listModels as catalog, mapEffort } from './models.js';
import { locateCli } from './cli-locate.js';
import { asksToLeaveSandbox, needsShellSandbox, sharedGitDirs, shellSandbox } from './claude-sandbox.js';

/**
 * Auto runs without permission prompts so reads, writes, and commands also work outside the folder.
 * Tanya (`ask`) uses the default mode, so each action outside Claude's auto-allowed set asks the app.
 * A write-limited chat (worktree, several folders) runs Auto in the default mode instead, because
 * `bypassPermissions` leaves the shell sandbox without asking. The app answers its other prompts itself, and the
 * write block below keeps writes inside the worktree so it cannot touch the origin checkout (SPEC §3).
 */
function permissionMode(opts: AgentOptions) {
  const preset = permissionPreset(opts.permission);
  if (preset === 'read' || preset === 'ask' || asksToLeaveSandbox(opts)) return 'default';
  return 'bypassPermissions';
}

/**
 * The prompt goes through stdin as stream-json so the user can add messages while the turn runs.
 * Replayed user messages tell when Claude has read them.
 */
export function buildArgs(opts: AgentOptions, gitDirs: readonly string[] = []) {
  const preset = permissionPreset(opts.permission);
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--replay-user-messages',
    '--strict-mcp-config', '--disable-slash-commands',
    '--setting-sources', 'project',
    '--permission-mode', permissionMode(opts)];
  const mcpServers = serverConfig(opts, 'claude');
  // A Plan turn reaches MCP only after the user allowed it (opts.mcpAccess), then without per-call prompts.
  const planMcp = preset === 'read' && Object.keys(mcpServers).length > 0;
  if (Object.keys(mcpServers).length) args.push('--mcp-config', JSON.stringify({ mcpServers }));
  if (opts.minimal) args.push('--tools', '', '--no-session-persistence');
  else if (preset === 'read') {
    const tools = ['Read', 'Glob', 'Grep', ...(opts.networkAccess === true ? ['WebFetch', 'WebSearch'] : [])];
    args.push('--restricted', '--tools', tools.join(','));
  }
  // The prompt channel also unlocks question and plan-mode tools, which Auto has no screen for.
  const channelTools = preset === 'edit' && claudeAsks(opts)
    ? ',AskUserQuestion,EnterPlanMode,ExitPlanMode,SendToProject,SendToProjectContext' : '';
  args.push('--disallowedTools', (preset === 'read' && !planMcp) || opts.minimal ? 'Artifact,Skill,mcp__*' : `Artifact,Skill${channelTools}`);
  const extraDirs = new Set<string>();
  for (const dir of opts.additionalDirs ?? []) {
    if (dir && dir !== opts.cwd) extraDirs.add(dir);
  }
  if (opts.artifactOutput && preset !== 'read' && opts.artifactOutput !== opts.cwd) extraDirs.add(opts.artifactOutput);
  for (const dir of extraDirs) args.push('--add-dir', dir);
  // Without this flag the CLI denies prompts itself and never sends can_use_tool.
  if (claudeAsks(opts)) args.push('--permission-prompt-tool', 'stdio');
  // Worktree sessions must not write into the origin checkout outside their working directory.
  const permissions: { blockWritesOutsideWorkingDirectories?: boolean; allow?: string[] } = {};
  if (opts.protectWrites && !opts.minimal) permissions.blockWritesOutsideWorkingDirectories = true;
  if ((opts.networkAccess === true || asksToLeaveSandbox(opts)) && !opts.minimal) permissions.allow = ['WebFetch', 'WebSearch'];
  if (planMcp) permissions.allow = [...permissions.allow ?? [], ...Object.keys(mcpServers).map(name => 'mcp__' + name)];
  args.push(`--settings=${JSON.stringify({
    disableArtifact: true, ...(limitsContext(opts) ? { autoCompactWindow: AUTO_COMPACT_TOKENS.claude } : {}), permissions,
    ...(needsShellSandbox(opts) ? shellSandbox(opts, gitDirs) : {}),
  })}`);
  if (opts.sessionId) args.push('--resume', opts.sessionId);
  // A side chat forks the parent session into a new, unsaved session, so the parent transcript is never appended to.
  if (opts.sideChat && opts.sessionId && !opts.minimal) args.push('--fork-session', '--no-session-persistence');
  const model = opts.pinnedModel ?? opts.model;
  if (model) args.push('--model', model);
  const effort = mapEffort('claude', opts.effort);
  if (effort) args.push('--effort', effort);
  return args;
}

/**
 * A permission prompt from the CLI. The host answers it over stdin, so a turn whose host cannot
 * answer (internal tasks) is denied here instead of waiting forever.
 */
function controlEvents(record: CliRecord, state: StreamState): AgentEvent[] {
  const request = object(record.request);
  const id = typeof record.request_id === 'string' ? record.request_id : '';
  // The CLI names the request kind in `subtype`; `type` is accepted for older builds.
  const kind = request.subtype ?? request.type;
  const input = request.input ?? request.tool_input ?? {};
  if (state.controlInputs?.has(id)) return [];
  if (id) state.controlInputs?.set(id, input);
  const interactive = id && kind === 'can_use_tool' && state.interactive && state.respondControl;
  if (!interactive) {
    if (id) state.respondControl?.(id, false, 'Izin untuk tindakan ini tidak tersedia di aplikasi.');
    return [];
  }
  const tool = typeof request.tool_name === 'string' && request.tool_name ? request.tool_name : 'Alat';
  const mcp = tool.startsWith('mcp__');
  const fields = object(input);
  const leavesSandbox = fields.dangerouslyDisableSandbox === true;
  if (state.allowsControl?.(tool, request)) {
    state.respondControl?.(id, true);
    return [];
  }
  const path = mcp ? undefined : fields.file_path ?? fields.path ?? fields.notebook_path;
  // MCP tools have arbitrary argument shapes. Keep their preview transient and mask credential fields.
  const detail = mcp ? JSON.stringify(input, (key, value) => {
    if (/token|authorization|secret|passw|api.?key|cookie|credential|headers?/i.test(key)) return '[disembunyikan]';
    if (typeof value === 'string' && /^https?:/i.test(value)) {
      try {
        const url = new URL(value);
        return url.origin + url.pathname;
      } catch { return '[URL disembunyikan]'; }
    }
    return value;
  }, 2) : fields.command ?? fields.url ?? fields.query ?? path ?? '';
  const event: Extract<AgentEvent, {type: 'approval'}> = { type: 'approval', id, tool, write: isWriteTool(tool) };
  if (typeof path === 'string' && path) event.path = path;
  if (typeof detail === 'string' && detail) event.detail = detail;
  if (leavesSandbox) event.sandboxExit = { command: text(fields.command) };
  return [event];
}

function claudeDenial(record: CliRecord, state: StreamState) {
  if (typeof record.tool_name !== 'string' || !record.tool_name.trim()) return [];
  const input = object(record.input ?? record.tool_input);
  const event = deniedEvent({
    tool: record.tool_name, key: record.tool_use_id,
    path: input.file_path ?? input.notebook_path ?? input.path,
  });
  if (event.key) {
    const seen = state.deniedTools ??= new Set();
    if (seen.has(event.key)) return [];
    seen.add(event.key);
  }
  return [event];
}

/** One stream-json user message line for stdin. */
export function userLine(text: string) {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })}\n`;
}

function contentText(content: unknown) {
  if (typeof content === 'string') return content;
  return records(content).map(block => block.type === 'text' ? text(block.text) : '').join('');
}

/**
 * A replayed user message: the first one is the prompt; later ones are messages the user added during
 * the turn, now read by Claude.
 */
function replayedInput(record: CliRecord, state: StreamState) {
  const text = contentText(object(record.message).content);
  if (text.startsWith('<task-notification>')) return [];
  if (!state.promptReplayed) {
    state.promptReplayed = true;
    return [];
  }
  const sent = state.pendingInput?.shift();
  if (!sent) return [];
  if (state.sawText) state.textBreak = true;
  return [step('input', 'Pesan tambahan', text || sent.text, 'done', sent.id ? { inputId: sent.id } as import('../types.js').StepInfo : undefined)];
}

/** Start a new paragraph for text written after an added message, a tool call, or the end of the turn. */
function withTextBreak(events: AgentEvent[], state: StreamState): AgentEvent[] {
  if (!state.textBreak) return events;
  const index = events.findIndex(event => event.type === 'text' && event.delta);
  if (index < 0) return events;
  state.textBreak = false;
  const copy = [...events];
  const event = copy[index];
  if (event.type === 'text') copy[index] = { ...event, delta: `\n\n${event.delta}` };
  return copy;
}

const PLAN_TOOLS = /^(todowrite|taskcreate|taskupdate)$/i;

function taskIdFromResult(block: CliRecord, toolUseResult: unknown) {
  const content = Array.isArray(block.content)
    ? records(block.content).map(item => text(item.text)).join(' ') : block.content;
  let data = toolUseResult;
  if (!data && typeof content === 'string') {
    try { data = JSON.parse(content); } catch { /* Some CLI builds return a sentence. */ }
  }
  const fields = object(data);
  const id = object(fields.task).id ?? fields.taskId ?? fields.id
    ?? (typeof content === 'string' ? /^Task #([^\s:]+) created\b/i.exec(content.trim())?.[1] : null);
  return typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : '';
}

function applyPlanResult({ name, input }: ClaudeTool, block: CliRecord, state: StreamState, toolUseResult: unknown): AgentEvent[] {
  const tasks = state.planTasks ??= new Map();
  switch (name.toLowerCase()) {
    case 'todowrite': {
      const todos = normalizeTodos(input?.todos);
      return todos ? [planStep(todos, state.sessionId ?? state.resumedSessionId)] : [];
    }
    case 'taskcreate': {
      const id = taskIdFromResult(block, toolUseResult);
      const subject = input?.subject ?? input?.description;
      if (!id || typeof subject !== 'string' || !subject.trim()) return [];
      tasks.set(id, { taskId: id, text: subject.trim(), status: 'pending' });
      break;
    }
    case 'taskupdate': {
      const value = input?.taskId ?? input?.id;
      const id = typeof value === 'string' || finite(value) ? String(value) : '';
      const task = tasks.get(id);
      if (!task) return [];
      if (input?.status === 'deleted') tasks.delete(id);
      else {
        if (input?.status === 'pending' || input?.status === 'in_progress' || input?.status === 'completed') task.status = input.status;
        if (typeof input?.subject === 'string' && input.subject.trim()) task.text = input.subject.trim();
      }
      break;
    }
  }
  return [planStep([...tasks.values()], state.sessionId ?? state.resumedSessionId)];
}

/** Map a Claude tool name to the step kind shown in the Work Block. */
function toolKind(name: string): StepEvent['kind'] {
  if (/^(bash|shell|terminal)$/.test(name.toLowerCase())) return 'command';
  if (/^(read|write|edit|multiedit|notebookedit|glob|grep)$/i.test(name)) return 'file';
  return PLAN_TOOLS.test(name) || /plan|todo/i.test(name) ? 'plan' : 'tool';
}

/**
 * A thinking block starts streaming: show the reasoning marker as running. The key is queued so the
 * complete thinking block (which arrives later, in order) upgrades this same step.
 */
function startedThinking(state: StreamState) {
  state.thinkingCount = (state.thinkingCount ?? 0) + 1;
  const key = `thinking:${state.messageId ?? ''}:${state.thinkingCount}`;
  state.thinkingKeys ??= [];
  state.thinkingKeys.push(key);
  return [{ ...step('thinking', 'Penalaran', '', 'running'), key }];
}

/**
 * A tool call starts streaming: show it as running before its full input arrives. The complete
 * assistant record later upgrades the same step (same key) with its parameters and diff.
 */
function startedTool(block: CliRecord, state: StreamState) {
  if (typeof block.id !== 'string' || !block.id) return [];
  state.tools ??= new Map();
  if (state.tools.has(block.id)) return [];
  const name = typeof block.name === 'string' ? block.name : 'Aktivitas agen';
  const kind = toolKind(name);
  const planTodo = PLAN_TOOLS.test(name);
  state.tools.set(block.id, { kind, name, planTodo, silent: kind === 'plan', complete: false });
  if (planTodo || kind === 'plan') return [];
  return [{ ...step(kind, toolLabel(name), '', 'running'), key: block.id }];
}

/** `mcp__<server>__<tool>`; the call ID is forwarded to the server in `_meta`. */
function claudeMcp(id: string | undefined, name: string | undefined, input: unknown): Pick<StepEvent, 'mcp'> {
  const match = /^mcp__(.+?)__(.+)$/.exec(name ?? '');
  return match && id ? { mcp: { server: match[1], tool: match[2], args: object(input), callId: id } } : {};
}

function claudeTool(block: CliRecord, state: StreamState) {
  const id = text(block.id);
  const input = object(block.input);
  const name = typeof block.name === 'string' ? block.name : 'Aktivitas agen';
  const planTodo = PLAN_TOOLS.test(name);
  const kind = toolKind(name);
  state.tools ??= new Map();
  if (id && state.tools.get(id)?.complete) return [];
  const delegated = /^(agent|task)$/i.test(name);
  const background = Boolean(id && (delegated || input.run_in_background === true));
  const tool: ClaudeTool = { kind, name, input: isRecord(block.input) ? input : undefined, planTodo, silent: kind === 'plan', background, complete: true };
  if (id) state.tools.set(id, tool);
  if (id && background) {
    (state.backgroundTools ??= new Map()).set(id, tool);
    const title = input.description ?? (delegated ? 'Subagen' : 'Perintah');
    tool.title = title;
    return [backgroundStep(id, tool, input.prompt, 'running')];
  }
  if (planTodo) return [];
  if (name === 'ExitPlanMode' && typeof input.plan === 'string') {
    return [step('plan', 'Rencana mode baca', input.plan, 'done')];
  }
  const detail = input.command ?? input.file_path ?? block.input;
  const event = step(kind, toolLabel(name), detail, 'running', claudeStepInfo(name, block.input));
  return [id ? { ...event, key: id } : event];
}

function backgroundStep(key: string, tool: ClaudeTool, detail: unknown, status: StepEvent['state']): StepEvent {
  return { ...step(tool.kind, tool.title || toolLabel(tool.name), detail, status, claudeStepInfo(tool.name, tool.input)), key, background: true };
}

function backgroundNotice(record: CliRecord, state: StreamState) {
  const keys = state.backgroundTaskKeys ??= new Map();
  const taskId = text(record.task_id);
  const useId = text(record.tool_use_id);
  if (useId && taskId) keys.set(taskId, useId);
  const key = useId || keys.get(taskId);
  if (!key) return [];
  const tool = state.backgroundTools?.get(key);
  if (!tool || record.subtype !== 'task_notification') return [];
  if (!['completed', 'failed', 'stopped', 'cancelled', 'canceled'].includes(text(record.status))) return [];
  const summary = typeof record.summary === 'string' ? record.summary : '';
  const detail = tool.transcript && !summary.includes(tool.transcript)
    ? [tool.transcript, summary].filter(Boolean).join('\n\n') : summary;
  return [backgroundStep(key, tool, detail, record.status === 'completed' ? 'done' : 'error')];
}

function textMessage(state: StreamState, id?: string) {
  const messages = state.textMessages ??= new Map();
  const message = messages.get(id) ?? { partials: new Map<number, string>(), nextSnapshot: 0 };
  messages.set(id, message);
  return message;
}

function messageBlocks(record: CliRecord, state: StreamState, role: 'assistant' | 'user'): AgentEvent[] {
  const message = object(record.message);
  const blocks = records(message.content);
  if (role === 'assistant' && typeof record.uuid === 'string' && record.uuid) {
    const snapshots = state.assistantSnapshots ??= new Set();
    if (snapshots.has(record.uuid)) return [];
    snapshots.add(record.uuid);
  }
  return blocks.flatMap<AgentEvent>(block => {
    if (!block || typeof block !== 'object') return [];
    if (role === 'assistant') {
      if (block.type === 'text') {
        const entry = textMessage(state, text(message.id) || state.messageId);
        // Verbose assistant records contain one completed block at a time.
        const streamed = [...entry.partials.values()][entry.nextSnapshot++] ?? '';
        const snapshot = text(block.text);
        const delta = snapshot.startsWith(streamed) ? snapshot.slice(streamed.length) : '';
        state.sawText ||= Boolean(delta);
        return delta ? [{ type: 'text', delta }] : [];
      }
      if (block.type === 'tool_use' || block.type === 'server_tool_use') return claudeTool(block, state);
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        // Claude's thinking text is often empty in print mode; the running marker opened while streaming
        // is closed here, in the same order, so the Work Block treats both agents alike.
        const key = state.thinkingKeys?.shift();
        const event = step('thinking', 'Penalaran', block.thinking);
        return [key ? { ...event, key } : event];
      }
      return [unknownStep(block)];
    }
    if (block.type === 'tool_result') {
      const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined;
      const tool = id === undefined ? undefined : state.tools?.get(id);
      if (id !== undefined && tool?.background) {
        const result = object(record.tool_use_result);
        if (!block.is_error && (result?.isAsync || result?.backgroundTaskId || tool.input?.run_in_background)) return [];
        return [backgroundStep(id, tool, block.content, block.is_error ? 'error' : 'done')];
      }
      // Plan results ("Todos have been modified…") would overwrite the checklist.
      if (tool?.planTodo) {
        const completed = state.completedPlanTools ??= new Set();
        if (completed.has(id)) return [];
        completed.add(id);
        if (block.is_error) return [step('tool', tool.name, block.content, 'error')];
        return applyPlanResult(tool, block, state, blocks.length === 1 ? record.tool_use_result : null);
      }
      if (tool?.silent && !block.is_error) return [];
      const command = text(tool?.input?.command);
      const info = command && tool ? prCreationInfo(claudeStepInfo(tool.name, tool.input), command, block.content, !block.is_error) : undefined;
      const event = step(tool?.kind ?? 'tool', toolLabel(tool?.name) || 'Hasil alat', block.content,
        block.is_error ? 'error' : 'done', info?.createdPullRequest ? info : undefined);
      const events = [tool && id ? { ...event, key: id, ...claudeMcp(id, tool.name, tool.input) } : event];
      if (state.readOnly && block.is_error && tool?.name === 'ExitPlanMode') {
        return [...events, ...claudeDenial({ tool_name: tool.name, tool_use_id: block.tool_use_id }, state)];
      }
      return events;
    }
    return [];
  });
}

function partial(value: unknown, state: StreamState): AgentEvent[] {
  const event = object(value);
  const messageId = text(object(event.message).id);
  const block = object(event.content_block);
  const delta = object(event.delta);
  switch (event?.type) {
    case 'message_start':
      // Text after a tool call comes in a new message; keep it out of the paragraph before the call.
      if (state.sawText && messageId && messageId !== state.messageId) state.textBreak = true;
      state.messageId = messageId || state.messageId;
      return [];
    case 'content_block_start':
    case 'content_block_delta': {
      if (event.type === 'content_block_start' && block.type !== 'text') {
        if (block?.type === 'thinking' || block?.type === 'redacted_thinking') return startedThinking(state);
        return block?.type === 'tool_use' || block?.type === 'server_tool_use' ? startedTool(block, state) : [];
      }
      if (event.type === 'content_block_delta' && delta.type && delta.type !== 'text_delta') return [];
      const text = block.text ?? delta.text;
      if (typeof text !== 'string') return [];
      const key = finite(event.index) ? event.index : 0;
      const { partials } = textMessage(state, state.messageId);
      partials.set(key, (partials.get(key) ?? '') + text);
      if (!text) return [];
      state.sawText = true;
      return [{ type: 'text', delta: text }];
    }
    case 'content_block_stop':
    case 'message_delta':
    case 'message_stop':
    case 'ping':
      return [];
    default:
      return [unknownStep(event)];
  }
}

export function parseLine(line: string, state: StreamState = {}): AgentEvent[] {
  // Each reply after the turn ended starts its own paragraph below the answer.
  if (state.backgroundOnly && !state.followupStarted) {
    state.followupStarted = true;
    state.textBreak = Boolean(state.sawText);
  }
  return withTextBreak(parseClaudeLine(line, state), state);
}

const hasToolResult = (record: CliRecord) => records(object(record.message).content).some(block => block.type === 'tool_result');

function parseClaudeLine(line: string, state: StreamState): AgentEvent[] {
  const record = parseRecord(line);
  if (!record) return [];
  if (record.type === 'control_cancel_request') {
    const id = record.request_id;
    return typeof id === 'string' && state.controlInputs?.delete(id) ? [{ type: 'approval-resolved', id }] : [];
  }
  // Acknowledges a control message the app sent; it carries nothing for the chat.
  if (record.type === 'control_response') return [];
  if (record.type === 'control_request') return controlEvents(record, state);
  if (record.type === 'system' && ['task_started', 'task_notification'].includes(text(record.subtype))) {
    return backgroundNotice(record, state);
  }
  if (typeof record.parent_tool_use_id === 'string' && record.parent_tool_use_id) {
    const tool = state.backgroundTools?.get(record.parent_tool_use_id);
    if (!tool || record.type !== 'assistant') return [];
    const snapshots = tool.snapshots ??= new Set();
    if (typeof record.uuid === 'string' && record.uuid) {
      if (snapshots.has(record.uuid)) return [];
      snapshots.add(record.uuid);
    }
    const text = contentText(object(record.message).content);
    if (!text) return [];
    tool.transcript = [tool.transcript, text].filter(Boolean).join('\n').slice(0, 8_000);
    return [backgroundStep(record.parent_tool_use_id, tool, tool.transcript, 'running')];
  }
  // On a reused stream, only the echo of our own prompt starts this turn. Claude can emit
  // another assistant reply and result for a background notification while the stream is idle.
  if (state.awaitingPromptEcho !== undefined) {
    if (record.type !== 'user' || !record.isReplay || contentText(object(record.message).content) !== state.awaitingPromptEcho) return [];
    delete state.awaitingPromptEcho;
  }
  // After the reply ended, Claude may answer a finished background task; that answer still belongs to the turn.
  if (state.backgroundOnly) {
    if (record.type === 'result') state.followupStarted = false;
    // Tool results close the steps of that answer; replayed prompts and notifications stay out.
    if (!['stream_event', 'assistant', 'result'].includes(text(record.type)) && !(record.type === 'user' && hasToolResult(record))) return [];
  }
  switch (record.type) {
    case 'system':
      if (record.subtype === 'init') {
        const model = typeof record.model === 'string' && record.model ? { model: record.model } : {};
        return sessionEvent(state, record.session_id).map(event => ({ ...event, ...model }));
      }
      if (record.subtype === 'permission_denied') return claudeDenial(record, state);
      if (record.subtype === 'compact_boundary') {
        const { pre_tokens: before, post_tokens: after } = object(record.compact_metadata);
        return [compactStep(text(record.uuid) || undefined, { before: finite(before) ? before : undefined, after: finite(after) ? after : undefined })];
      }
      // Task lifecycle notes and startup hook chatter are status for the panel, not chat rows.
      if (['background_tasks_changed', 'commands_changed', 'plugin_install', 'post_turn_summary',
        'status', 'task_progress', 'task_summary', 'task_updated', 'thinking_tokens'].includes(text(record.subtype))
        || text(record.subtype).startsWith('hook_')) return [];
      return [unknownStep(record)];
    case 'stream_event':
      return partial(record.event, state);
    case 'assistant':
    case 'user':
      if (record.type === 'user' && record.isReplay
        && !hasToolResult(record)) return replayedInput(record, state);
      return record.error ? failureEvents('claude', {
        code: object(record.error).code ?? record.error,
        message: object(record.error).message ?? records(object(record.message).content)[0]?.text,
      }) : messageBlocks(record, state, record.type);
    case 'rate_limit_event': {
      const info = object(record.rate_limit_info);
      const window = object(object(info.unifiedWindows)[text(info.rateLimitType) || 'five_hour']);
      const event = limitEvent('claude', { ...window, ...info });
      if (info.unifiedWindows && typeof info.unifiedWindows === 'object') {
        const windows: Record<string, Pick<typeof event, 'utilization' | 'resetsAt' | 'status'>> = {};
        for (const [key, entry] of Object.entries(info.unifiedWindows)) {
          if (!entry || typeof entry !== 'object') continue;
          const normalized = limitEvent('claude', entry);
          windows[key] = {
            utilization: normalized.utilization,
            resetsAt: normalized.resetsAt,
            status: normalized.status,
          };
        }
        if (Object.keys(windows).length) event.windows = windows;
      }
      if (!event.windows && info.rateLimitType === 'seven_day') {
        const { utilization, resetsAt, status } = event;
        event.windows = { seven_day: { utilization, resetsAt, status } };
      }
      return [event];
    }
    case 'error':
      return failureEvents('claude', record.error ?? record);
    case 'result': {
      const failed = record.is_error === true || array(record.errors).some(error => typeof error === 'string' || isRecord(error)) || (typeof record.subtype === 'string' && record.subtype.startsWith('error'));
      const terminal = record.terminal_reason ?? record.stop_reason ?? record.subtype;
      const stopped = terminalStatus(terminal) === 'stopped';
      const iterations = records(object(record.usage).iterations);
      const lastIter = iterations.at(-1);
      const contextTokens = lastIter
        ? [lastIter.input_tokens, lastIter.cache_creation_input_tokens, lastIter.cache_read_input_tokens].filter(finite).reduce((sum, value) => sum + value, 0)
        : undefined;
      const contextWindow = Object.values(object(record.modelUsage)).map(entry => object(entry).contextWindow)
        .find(value => finite(value) && value > 0);
      const events: AgentEvent[] = [
        ...sessionEvent(state, record.session_id),
        ...usageEvent(record.usage, { inputIncludesCache: false, contextTokens, contextWindow: finite(contextWindow) ? contextWindow : undefined }),
      ];
      for (const denial of records(record.permission_denials)) {
        events.push(...claudeDenial(denial, state));
      }
      if (stopped) return [...events, { type: 'done', status: 'stopped' }];
      if (failed) {
        return [...events, ...failureEvents('claude', {
          code: record.api_error_status ?? record.subtype,
          message: record.errors ?? record.error ?? record.result,
        }), { type: 'done', status: 'error' }];
      }
      if (!state.sawText && typeof record.result === 'string' && record.result) {
        events.push({ type: 'text', delta: record.result });
        state.sawText = true;
      }
      // A message sent just before this result starts one more turn in the same process.
      if (state.pendingInput?.length) return events;
      return [...events, { type: 'done', status: 'success' }];
    }
    default:
      return [unknownStep(record)];
  }
}

export function run(platform: HostPlatform, opts: AgentOptions) {
  return runAgent(platform, opts, 'claude', async (host, options) => {
    const located = await locateCli(host, 'claude', { command: options.command });
    const gitDirs = needsShellSandbox(options) ? await sharedGitDirs(host, options.additionalDirs ?? []) : [];
    return [located.command, [...located.prefix, ...buildArgs(options, gitDirs)]];
  }, parseLine, { initial: userLine(opts.prompt), encode: userLine });
}

/** Re-attach to a persistent turn started with `opts.sessionKey`. */
export function attach(platform: HostPlatform, opts: AgentOptions) {
  return attachAgent(platform, opts, 'claude', parseLine);
}

export function listModels(platform?: HostPlatform, options?: ModelOptions) {
  return catalog('claude', platform, options);
}
