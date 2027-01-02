import { prCreationInfo } from './pr-output.js';
import type { AgentEvent, StepEvent } from '../types.js';
import type { AgentOptions, HostPlatform } from './common.js';
import type { ModelOptions } from './models.js';
import type { StreamState } from './stream-state.js';
import { array, finite, isRecord, record as object, records, text, type CliRecord } from './cli-data.js';
import { codexServers, serverConfig } from '../chat-extensions.js';
import { useAppServer } from './interactive-process.js';
import { normalizeTodos, planStep } from './plan-step.js';
import {
  absoluteCommand, deniedEvent, failureEvents, limitEvent, parseRecord, permissionPreset, runAgent, attachAgent, sessionEvent,
  snapshotDelta, step, stepState, terminalStatus, toolLabel, unknownStep, usageEvent,
} from './common.js';
import { codexStepInfo } from '../step-info.js';
import { listModels as catalog, mapEffort } from './models.js';
import { locateCli } from './cli-locate.js';
import { resumeWarning } from './codex-diagnostics.js';
import { withCodexContext } from './codex-context.js';
import { AUTO_COMPACT_TOKENS, limitsContext } from './context-limit.js';

const modes = { read: 'read-only', edit: 'workspace-write' };

const READ_ONLY_WRITE_FAILURE = /\bread[- ]only file system\b|^(?:(?:[^\s:]+\/)?(?:touch|mkdir|rmdir|rm|cp|mv|install|tee|truncate):|[^\n]*\b(?:cannot (?:create|write)|failed to (?:create|write))\b)[^\n]*\b(?:permission denied|operation not permitted)\b/im;

/**
 * Auto runs without a sandbox so reads, writes, and commands also work outside the folder. Tanya stays in
 * `workspace-write` because `codex exec` has no approval channel. A worktree chat keeps `workspace-write`
 * so it cannot touch the origin checkout (SPEC §3).
 */
function sandboxMode(opts: AgentOptions) {
  const preset = permissionPreset(opts.permission);
  if (preset === 'read') return modes.read;
  if (preset === 'ask' || opts.protectWrites) return modes.edit;
  return 'danger-full-access';
}

function messageEvents(item: CliRecord, state: StreamState) {
  const messages = state.messages ??= new Map();
  const offsets = state.messageOffsets ??= new Map();
  const key = text(item.id) || text(item.phase) || 'message';
  const startsMessage = messages.size > 0 && !messages.has(key);
  const events = snapshotDelta(messages, key, item.text);
  if (events.length) {
    const [event] = events;
    if (!offsets.has(key)) offsets.set(key, state.textLength ?? 0);
    if (startsMessage && !state.endsWithNewline && !/^\r?\n/.test(event.delta)) event.delta = '\n' + event.delta;
    state.endsWithNewline = /\n[ \t]*$/.test(event.delta);
    state.textLength = (state.textLength ?? 0) + event.delta.length;
  }
  if (item.phase === 'final_answer' && !state.hasAnswerOffset && offsets.has(key)) {
    state.hasAnswerOffset = true;
    if (!events.length) events.push({ type: 'text', delta: '' });
    events[0].answerOffset = offsets.get(key);
  }
  return events;
}

const contextArgs = (opts: AgentOptions) => limitsContext(opts) ? ['-c', `model_auto_compact_token_limit=${AUTO_COMPACT_TOKENS.codex}`] : [];

export function buildArgs(opts: AgentOptions) {
  const sandbox = sandboxMode(opts);
  // The resume subcommand uses the process cwd and accepts sandbox_mode via config.
  const args = opts.sessionId
    ? ['exec', 'resume', opts.sessionId, '--json', '--skip-git-repo-check', '-c', `sandbox_mode="${sandbox}"`]
    : ['exec', '--json', '--skip-git-repo-check', '-C', opts.cwd, '-s', sandbox];
  args.push('--ignore-user-config', '-c', codexServers(opts), '-c', 'approval_policy="never"', ...contextArgs(opts));
  if (sandbox === modes.edit) {
    const writableRoots = [...new Set([
      ...(opts.additionalDirs ?? []),
      ...(opts.artifactOutput ? [opts.artifactOutput] : []),
    ].filter(dir => Boolean(dir) && dir !== opts.cwd))];
    if (writableRoots.length) {
      args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(writableRoots)}`);
    }
  }
  const auto = permissionPreset(opts.permission) === 'edit';
  if ((opts.networkAccess ?? auto) && sandbox === modes.edit && !opts.minimal) {
    args.push('-c', 'sandbox_workspace_write.network_access=true');
  }
  if (opts.networkAccess === true && sandbox === modes.read && !opts.minimal) {
    args.push('-c', 'web_search="live"');
  }
  if (opts.minimal) args.push('--ephemeral');
  if (opts.model) args.push('-m', opts.model);
  const effort = mapEffort('codex', opts.effort);
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  return [...args, '--', opts.prompt];
}

/** `app-server` always reads the user's config.toml, so its plugins, hooks, apps, and notifier are switched off here. */
export function buildServerArgs(opts: AgentOptions) {
  const auto = permissionPreset(opts.permission) === 'edit';
  const approval = auto ? 'never' : 'on-request';
  // Auto's granular policy rejects MCP prompts, so tools of the servers chosen in the app are approved up front.
  const approvedTools = auto ? Object.keys(serverConfig(opts, 'codex'))
    .flatMap(name => ['-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`]) : [];
  return ['app-server', '--stdio', '--disable', 'plugins', '--disable', 'hooks', '--disable', 'apps', '-c', 'notify=[]',
    '-c', codexServers(opts), ...approvedTools, '-c', `approval_policy="${approval}"`, ...contextArgs(opts)];
}

function collaborationEvents(item: CliRecord, status: StepEvent['state'], state: StreamState): StepEvent[] {
  const agents = state.backgroundAgents ??= new Map();
  const events: StepEvent[] = [];
  if (item.tool === 'spawn_agent') {
    for (const receiver of array(item.receiver_thread_ids)) {
      if (typeof receiver !== 'string' || agents.has(receiver)) continue;
      const key = `subagent:${receiver}`;
      const event = { ...step('tool', 'Subagen', item.prompt, status === 'error' ? 'error' : 'running'), background: true, key };
      agents.set(receiver, event);
      events.push(event);
    }
    if (!events.length && status === 'error' && typeof item.id === 'string' && !array(item.receiver_thread_ids).length) {
      events.push({ ...step('tool', 'Subagen', item.error, 'error'), key: item.id, background: true });
    }
  }
  for (const [receiver, value] of Object.entries(object(item.agents_states))) {
    const agent = object(value);
    const previous = agents.get(receiver);
    if (!previous || typeof agent?.status !== 'string') continue;
    const next = stepState(agent.status, agent.status === 'shutdown' || agent.status === 'not_found' ? 'error' : 'running');
    if (next === previous.state && !agent.message) continue;
    const update = { ...previous, state: next, detail: typeof agent.message === 'string' ? agent.message : previous.detail };
    agents.set(receiver, update);
    events.push(update);
  }
  return events;
}

function trackCommandOverlap(event: CliRecord, commands: Map<string, StepEvent>) {
  const updates = [];
  if (event.type !== 'agent_message' && event.type !== 'reasoning') {
    for (const command of commands.values()) {
      if (command.key === event.id || command.background) continue;
      command.background = true;
      updates.push({ ...command });
    }
  }
  return updates;
}

function itemEvents(record: CliRecord, state: StreamState): AgentEvent[] {
  const item = record.item;
  if (!isRecord(item)) return [unknownStep(record)];
  const fallback = record.type === 'item.completed' ? 'done' : 'running';
  const status = stepState(item.status, fallback);
  switch (item.type) {
    case 'agent_message':
      return messageEvents(item, state);
    case 'reasoning':
      return [step('thinking', 'Penalaran', item.text ?? item.summary, status)];
    case 'command_execution':
    case 'local_shell_call': {
      const commands = state.activeCommands ??= new Map();
      const key = typeof item.id === 'string' ? item.id : undefined;
      const background = item.run_in_background === true || (key && commands.get(key)?.background);
      const command = { ...step('command', item.command ?? 'Perintah', item.aggregated_output ?? item.output,
        item.exit_code != null && item.exit_code !== 0 ? 'error' : status,
        prCreationInfo(codexStepInfo(item), text(item.command), item.aggregated_output ?? item.output,
          record.type === 'item.completed' && status === 'done' && item.exit_code === 0)),
      ...(key ? { key } : {}), ...(background ? { background: true } : {}) };
      if (key && command.state === 'running') commands.set(key, { ...command });
      else if (key) commands.delete(key);
      if (state.readOnly && record.type === 'item.completed' && command.state === 'error'
        && READ_ONLY_WRITE_FAILURE.test(text(item.aggregated_output ?? item.output))) {
        return [command, deniedEvent({ tool: 'Bash', write: true, key })];
      }
      return [command];
    }
    case 'file_change':
    case 'patch_apply': {
      const info = codexStepInfo(item);

      const events: AgentEvent[] = [step('file', 'Perubahan file', item.changes ?? item.path, status, info)];
      // With approval_policy="never" a failed patch is a refusal only when the sandbox is read-only
      // or Codex says so; other failures (a patch that does not apply) stay ordinary errors.
      const refused = state.readOnly || /sandbox|read-only|permission|not permitted|denied/i
        .test(JSON.stringify(item.error ?? item.output ?? item.message ?? ''));
      if (record.type === 'item.completed' && status === 'error' && refused) {
        events.push(deniedEvent({ tool: item.type, path: info?.path ?? item.path, write: true, key: item.id }));
      }
      return events;
    }
    case 'todo_list':
    case 'plan': {
      const todos = normalizeTodos(item.items, { inferCurrent: item.type === 'todo_list' });
      return todos ? [planStep(todos, state.sessionId)] : [step('plan', 'Rencana', item.text, status)];
    }
    case 'mcp_tool_call':
    case 'tool_call':
    case 'web_search': {
      // The `exec` wrapper has no content; the command it runs arrives as its own item.
      if (item.type === 'tool_call' && item.tool === 'exec' && status !== 'error'
        && !item.result && !item.query && !item.arguments) return [];
      const fallback = item.type === 'web_search' ? toolLabel('web_search')
        : item.type === 'tool_call' ? 'Alat' : 'Alat MCP';
      const title = item.tool ? toolLabel(item.tool) : fallback;
      const event = step('tool', title, item.error ?? item.result ?? item.query ?? item.arguments, status);
      // `exec --json` numbers its items itself, so the server never sees this ID.
      return [item.type === 'mcp_tool_call' && item.server && item.tool
        ? { ...event, ...(typeof item.id === 'string' ? { key: item.id } : {}), mcp: { server: text(item.server), tool: text(item.tool), args: object(item.arguments) } } : event];
    }
    case 'agent_tool_call':
    case 'collab_tool_call':
      return collaborationEvents(item, status, state);
    case 'error': {
      const warning = resumeWarning(item.error ?? item);
      if (warning) return [warning];
      if (/^Model metadata for .* not found\. Defaulting to fallback metadata/.test(text(item.message))) {
        return [step('tool', 'Katalog model', item.message)];
      }
      return failureEvents('codex', item.error ?? item);
    }
    default:
      return [unknownStep(item)];
  }
}

export function parseLine(line: string, state: StreamState = {}): AgentEvent[] {
  const record = parseRecord(line);
  if (!record) return [];
  switch (record.type) {
    case 'thread.started':
      return sessionEvent(state, record.thread_id);
    case 'turn.started':
      return [];
    case 'item.started':
    case 'item.updated':
    case 'item.completed': {
      const overlap = record.type === 'item.started' && isRecord(record.item) && state.activeCommands
        ? trackCommandOverlap(record.item, state.activeCommands) : [];
      const events = itemEvents(record, state);
      for (const event of events) {
        if (event.type !== 'step') continue;
        const checklist = event.kind === 'plan' && event.info?.op === 'todo';
        const id = object(record.item).id;
        if (!checklist && event.key === undefined && typeof id === 'string') {
          event.key = id;
        }
      }
      return [...overlap, ...events];
    }
    case 'turn.completed':
      return [...usageEvent(record.usage), { type: 'done', status: 'success' }];
    case 'turn.failed':
    case 'error': {
      const error = record.error ?? record;
      const warning = record.type === 'error' && resumeWarning(error);
      if (warning) return [warning];
      const fields = object(error);
      const status = terminalStatus(fields.status ?? fields.code ?? error);
      if (status === 'stopped') return [{ type: 'done', status }];
      const signature = JSON.stringify([fields.code, fields.message ?? (typeof error === 'string' ? error : null)]);
      const events = signature === state.lastError ? [] : failureEvents('codex', error);
      state.lastError = signature;
      if (record.type === 'turn.failed') events.push({ type: 'done', status });
      return events;
    }
    case 'rate_limit':
    case 'rate_limits.updated':
      return [limitEvent('codex', object(record.rate_limits).primary ?? record.rate_limits ?? record)];
    default:
      return [unknownStep(record)];
  }
}

export function run(platform: HostPlatform, opts: AgentOptions) {
  const interactiveRpc = useAppServer(opts, platform);
  const settings = interactiveRpc ? { ...opts, interactiveRpc, effort: mapEffort('codex', opts.effort) } : { ...opts, interactiveRpc };
  const events = runAgent(platform, settings, 'codex', async (host, options) => {
    // Bun with codex.js is preferred; a codex binary elsewhere runs directly.
    const located = await locateCli(host, 'codex', {
      bunPath: options.command ?? options.bunPath,
      codexPath: options.codexPath,
    });
    const args = interactiveRpc ? buildServerArgs(options) : buildArgs(options);
    return [located.command, [...located.prefix, ...args]];
  }, parseLine, !interactiveRpc && opts.prompt === '-' ? '-' : undefined);
  return withCodexContext(platform, opts, events);
}

/** Re-attach to a persistent turn started with `opts.sessionKey`. */
export function attach(platform: HostPlatform, opts: AgentOptions) {
  return withCodexContext(platform, opts, attachAgent(platform, opts, 'codex', parseLine));
}

export function listModels(platform?: HostPlatform, options?: ModelOptions) {
  return catalog('codex', platform, options);
}
