import { prCreationInfo } from './pr-output.js';
import type { AgentEvent, StepEvent } from '../types.js';
import type { AgentOptions, HostPlatform } from './common.js';
import type { ModelOptions } from './models.js';
import type { StreamState } from './stream-state.js';
import { array, finite, isRecord, numeric, record as object, records, text, type CliRecord } from './cli-data.js';
import { canAsk } from './interactive-process.js';
import { locateCli } from './cli-locate.js';
import { normalizeTodos, planStep } from './plan-step.js';
import {
  absoluteCommand, deniedEvent, failureEvents, limitEvent, parseRecord, permissionPreset, prewarmAgent, runAgent,
  attachAgent, sessionEvent, snapshotDelta, step, stepState, terminalStatus, toolLabel, unknownStep, usageEvent,
} from './common.js';
import { AUTO_COMPACT_TOKENS, limitsContext } from './context-limit.js';
import { canGrantTurnNetwork } from '../turn-network.js';
import { agyStepInfo } from '../step-info.js';
import { agyModel, listModels as catalog, mapEffort } from './models.js';

// Headless agy uses session permissions. Plan uses the built-in file readers.
const READ_ONLY_DENY = ['write_to_file', 'replace_file_content', 'multi_replace_file_content', 'write_file', 'edit_file'];
const PLAN_DENY = [...READ_ONLY_DENY, 'write_file(*)', 'command(*)', 'mcp(*)', 'execute_url(*)'];
// Auto runs every command, like Claude Code's bypass mode and Codex's full access. `**` matches
// multi-argument commands, which `*` alone misses in agy 1.5.30 (verified by probe).
const AUTO_COMMAND_RULES = ['command(*)', 'command(**)'];

export function userLine(text: string) {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n`;
}

export function buildArgs(opts: AgentOptions) {
  const args = opts.minimal
    ? [`-p=${opts.prompt}`, '--output-format', 'stream-json', '--disable-slash-commands', `--add-dir=${opts.cwd}`]
    : ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', `--add-dir=${opts.cwd}`];
  const permission = permissionPreset(opts.permission);
  const extraDirs = new Set<string>();
  for (const dir of opts.additionalDirs ?? []) {
    if (dir && dir !== opts.cwd) extraDirs.add(dir);
  }
  if (opts.artifactOutput && permission !== 'read' && opts.artifactOutput !== opts.cwd) extraDirs.add(opts.artifactOutput);
  for (const dir of extraDirs) args.push(`--add-dir=${dir}`);
  const network = opts.networkAccess === true && canGrantTurnNetwork({ ...opts, agent: 'agy' });
  if (opts.minimal) {
    args.push(`--settings=${JSON.stringify({ agentMode: '', permissions: { allow: [], deny: PLAN_DENY } })}`);
  } else if (permission === 'read') {
    const allow = network ? ['read_url(*)'] : [];
    args.push('--sandbox', `--settings=${JSON.stringify({ agentMode: '', permissions: { allow, deny: PLAN_DENY } })}`);
  } else {
    const allow = [...AUTO_COMMAND_RULES];
    if (network || opts.protectWrites) {
      args.push('--sandbox');
      if (network) allow.push('read_url(*)');
    }
    args.push('--mode', 'accept-edits');
    args.push(`--settings=${JSON.stringify({ permissions: { allow, deny: ['mcp(*)'] } })}`);
  }
  if (opts.sessionId) args.push(`--conversation=${opts.sessionId}`);
  const model = agyModel(opts.model, opts.effort, opts.modelVariants);
  if (model) args.push(`--model=${model}`);
  const effort = mapEffort('agy', opts.effort);
  if (model && effort && !opts.modelVariants && !/-(?:low|medium|high|xhigh|max)$/i.test(model)) {
    args.push(`--effort=${effort}`);
  }
  if (opts.remote) {
    args.push('--remote-agent');
    if (opts.project) args.push(`--project=${opts.project}`);
  }
  return args;
}

/**
 * Builds the Work Block detail of a subagent step: the snapshot text followed by the streamed
 * output of every child registered under that step, in registration order. Children missing from
 * a later snapshot keep their output.
 */
function subagentDetail(state: StreamState, key: string, base: string) {
  const parts = [base];
  for (const [conversation, owner] of state.subagentSteps ?? []) {
    const text = state.subagentText?.get(conversation);
    if (owner.key === key && text) parts.push(`${state.subagentLabels?.get(conversation) ?? 'Subagen'}:\n${text}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

function stepUpdate(update: CliRecord, state: StreamState): AgentEvent[] {
  const type = typeof update.step_type === 'string' ? update.step_type.toLowerCase() : '';
  if (type === 'subagent') {
    const subagents = records(object(update.subagent_info).subagents);
    const byConversation = state.subagentSteps ??= new Map();
    const labels = state.subagentLabels ??= new Map();
    const bases = state.subagentBase ??= new Map();
    const descriptions = subagents.map(agent => {
      const name = agent?.role ?? agent?.type_name;
      const description = agent?.result ?? agent?.initial_prompt;
      return [name, description].filter(value => typeof value === 'string' && value).join(': ');
    }).join('\n');
    const parent = { ...step('tool', 'Subagen', descriptions, stepState(update.state)), background: true };
    if (Array.isArray(object(update.subagent_info).subagents) && Number.isInteger(update.step_index)) {
      const key = String(update.step_index);
      const keyed = { ...parent, key };
      bases.set(key, descriptions);
      subagents.forEach((agent, index) => {
        if (typeof agent?.conversation_id !== 'string') return;
        byConversation.set(agent.conversation_id, keyed);
        labels.set(agent.conversation_id, `${text(agent.role) || text(agent.type_name) || 'Subagen'} ${index + 1}`);
      });
      keyed.detail = subagentDetail(state, key, descriptions);
      return [keyed];
    }
    return [parent];
  }
  if (type === 'agent_response') {
    const responses = state.responses ??= new Map();
    const key = typeof update.step_index === 'number' ? update.step_index : 'response';
    const prefix = () => {
      if (!state.needsTextBreak) return '';
      state.needsTextBreak = false;
      return '\n\n';
    };
    if (typeof update.text_delta === 'string' && update.text_delta) {
      responses.set(key, (responses.get(key) ?? '') + update.text_delta);
      state.sawText = true;
      return [{ type: 'text', delta: prefix() + update.text_delta }];
    }
    const events = snapshotDelta(responses, key, update.text ?? update.response);
    if (events.length) {
      events[0] = { ...events[0], delta: prefix() + events[0].delta };
      state.sawText = true;
    }
    return events;
  }
  if (type === 'user_input') {
    const seen = state.seenUserInputs ??= new Set();
    const key = typeof update.step_index === 'number' ? update.step_index : seen.size;
    if (seen.has(key)) return [];
    seen.add(key);
    if (seen.size === 1) return [];
    const added = state.pendingInput?.shift();
    if (added) {
      state.needsTextBreak = Boolean(state.sawText);
      return [step('input', 'Pesan tambahan', added.text || '', 'done', added.id ? { inputId: added.id } as import('../types.js').StepInfo : undefined)];
    }
    return [];
  }
  if (['system_message', 'checkpoint'].includes(type)) return [];
  const tool = object(update.tool_info ?? update.tool_call ?? update.tool);
  const name = typeof tool.name === 'string' ? tool.name
    : typeof update.tool_name === 'string' ? update.tool_name : '';
  const category = `${type} ${name}`.toLowerCase();
  const params = object(tool.parameters ?? tool.arguments ?? tool.input);
  const error = update.error ?? tool.error;
  const status = error ? 'error' : stepState(update.state);
  const detail = object(error).message ?? error ?? update.output ?? tool.output ?? update.text_delta
    ?? update.text ?? update.command ?? update.path ?? params.CommandLine ?? params.TargetFile
    ?? params.AbsolutePath ?? params.Path ?? update.content ?? params;
  if (/think|reasoning/.test(category)) return [step('thinking', 'Penalaran', detail, status)];
  if (/plan|todo|update_steps/.test(category)) {
    if (status === 'error') return [step('tool', toolLabel(name) || 'Rencana', detail, status)];
    let output = detail;
    if (typeof output === 'string') {
      try { output = JSON.parse(output); } catch { /* Plain-text tool output. */ }
    }
    const fields = object(output);
    const items = Array.isArray(output) ? output : fields.items ?? fields.todos ?? fields.steps ?? fields.Todos
      ?? update.items ?? update.todos ?? update.steps ?? params.items ?? params.todos ?? params.Todos ?? params.steps;
    const todos = normalizeTodos(items);
    if (!todos && name === 'update_steps') return [];
    return todos ? [planStep(todos, state.sessionId)] : [step('plan', 'Rencana', detail, status)];
  }
  const info = agyStepInfo(name, params);
  if (/command|terminal|shell/.test(category)) {
    const index = update.step_index;
    const backgroundCommands = state.backgroundCommands ??= new Set();
    if (typeof index === 'number' && Number.isInteger(index) && (numeric(params.WaitMsBeforeAsync) > 0 || params.IsDaemon === true)) backgroundCommands.add(index);
    const background = typeof index === 'number' && backgroundCommands.has(index);
    if (status !== 'running' && typeof index === 'number') backgroundCommands.delete(index);
    const output = update.output ?? tool.output;
    const result = object(output);
    const exit = update.exit_code ?? tool.exit_code ?? result.exit_code ?? result.exitCode;
    const command = text(params.CommandLine ?? params.command ?? update.command);
    return [{ ...step('command', toolLabel(name) || 'Perintah', detail, status,
      prCreationInfo(info, command, output, status === 'done' && (exit === 0 || (exit === undefined && typeof update.state === 'string')))),
    ...(background ? { background: true } : {}) }];
  }
  if (/file|patch|directory|grep/.test(category)) return [step('file', toolLabel(name) || 'File', detail, status, info)];
  if (/tool|search|browser/.test(category)) return [step('tool', toolLabel(name) || 'Alat', detail, status)];
  return [unknownStep(update)];
}

function resultEvents(record: CliRecord, state: StreamState): AgentEvent[] {
  const result = isRecord(record.result) ? record.result : record;
  const stepUsage = [...(state.usageByStep?.values() ?? [])];
  const contextTokens = state.latestResponseStep === undefined ? undefined : state.usageByStep?.get(state.latestResponseStep)?.inputTokens;
  state.usageByStep?.clear();
  state.latestResponseStep = undefined;
  const totals = stepUsage.reduce((total, event) => ({
    input_tokens: total.input_tokens + event.inputTokens,
    output_tokens: total.output_tokens + event.outputTokens,
    cache_write_tokens: total.cache_write_tokens + (event.cacheWriteTokens ?? 0),
    cache_read_tokens: total.cache_read_tokens + (event.cacheReadTokens ?? 0),
    thinking_tokens: total.thinking_tokens + (event.thinkingTokens ?? 0),
  }), { input_tokens: 0, output_tokens: 0, cache_write_tokens: 0, cache_read_tokens: 0, thinking_tokens: 0 });
  // A partial breakdown cannot describe the whole turn.
  const { cache_write_tokens, cache_read_tokens, ...turnUsage } = totals;
  const stepTotals = {
    ...turnUsage,
    ...(stepUsage.every(event => event.cacheWriteTokens !== undefined) ? { cache_write_tokens } : {}),
    ...(stepUsage.every(event => event.cacheReadTokens !== undefined) ? { cache_read_tokens } : {}),
  };
  const useStepTotal = Boolean((numeric(result.num_turns) > 1 && stepUsage.length) || (!result.usage && stepUsage.length));
  const usage = useStepTotal ? stepTotals : result.usage ?? null;

  const events: AgentEvent[] = [
    ...sessionEvent(state, result.conversation_id ?? record.conversation_id),
    ...usageEvent(usage, { inputIncludesCache: useStepTotal, contextTokens }),
  ];
  for (const denial of records(result.denied_actions)) {
    const action = text(denial.action);
    events.push(deniedEvent({
      tool: denial.display_name ?? denial.tool ?? action, path: denial.path ?? denial.file ?? denial.target,
      write: /write|edit|create|delete|file_change/i.test(action) || undefined,
    }));
  }
  if (typeof result.status === 'string' && /^(success|completed|ok)$/i.test(result.status)) {
    const response = typeof result.response === 'string' ? result.response : '';
    if (!state.sawText && !response.trim() && array(result.denied_actions).length) {
      return [...events, ...failureEvents('agy', {
        code: 'EPERM', message: 'Antigravity tidak dapat menjalankan alat yang diperlukan tanpa izin.',
      }), { type: 'done', status: 'error' }];
    }
    if (!state.sawText && response) {
      events.push({ type: 'text', delta: response });
      state.sawText = true;
    }
    // A message added before this result starts one more turn in the same agy process.
    if (state.pendingInput?.length) {
      state.needsTextBreak = Boolean(state.sawText);
      return events;
    }
    return [...events, { type: 'done', status: 'success' }];
  }
  const status = terminalStatus(result.status);
  if (status === 'error') events.push(...failureEvents('agy', {
    code: object(result.error).code ?? result.code ?? result.status,
    message: object(result.error).message ?? result.error ?? result.message ?? result.response,
    resetsAt: result.resetsAt, utilization: result.utilization,
  }));
  return [...events, { type: 'done', status }];
}

export function parseLine(line: string, state: StreamState = {}): AgentEvent[] {
  const record = parseRecord(line);
  if (!record) return [];
  const event = record.event ?? (record.status && Object.hasOwn(record, 'conversation_id') ? 'result' : undefined);
  const update = isRecord(record.step_update) ? record.step_update : record;
  const index = finite(update.step_index) ? update.step_index : undefined;
  const parentConversation = state.sessionId ?? state.parentConversation;
  // Terminal records carry their conversation in `result`, or at the top level for error and limit records.
  const source = event === 'result' ? (object(record.result).conversation_id ?? record.conversation_id) : update.conversation_id;
  if (parentConversation && typeof source === 'string' && source && source !== parentConversation && event !== 'init') {
    // Records from another conversation never change the parent's session, text, or terminal status.
    // Only registered subagent children may decorate their own parent step.
    const parent = state.subagentSteps?.get(source);
    if (!parent) return [];
    const deltas = state.subagentText ??= new Map();
    if (event === 'step_update') {
      if (update.step_type !== 'agent_response' || typeof update.text_delta !== 'string') return [];
      deltas.set(source, ((deltas.get(source) ?? '') + update.text_delta).slice(0, 8_000));
    } else if (event === 'result') {
      const response = (isRecord(record.result) ? record.result : record).response;
      if (typeof response === 'string' && response.trim() && !deltas.has(source)) deltas.set(source, response.slice(0, 8_000));
    } else {
      return [];
    }
    return [{ ...parent, detail: subagentDetail(state, parent.key, state.subagentBase?.get(parent.key) ?? '') }];
  }
  if (event === 'step_update' && update.step_type === 'user_input' && !state.backgroundOnly) {
    const inputs = state.observedAgyInputs ??= new Set();
    if (index === undefined || !inputs.has(index)) state.awaitingUserInput = false;
    if (index !== undefined && Number.isInteger(index)) inputs.add(index);
  }
  if (state.awaitingUserInput || state.backgroundOnly) {
    if (event !== 'step_update' || !(update.step_type === 'subagent' || (index !== undefined && state.backgroundCommands?.has(index)))) return [];
  }
  switch (event) {
    case 'init':
      return sessionEvent(state, record.conversation_id ?? object(record.init).conversation_id);
    case 'step_update': {
      const [usage] = usageEvent(update.usage, { inputIncludesCache: false });
      const key = index ?? 'latest';
      if (usage) (state.usageByStep ??= new Map()).set(key, usage);
      if (update.step_type === 'agent_response') {
        const latest = state.latestResponseStep;
        if (typeof latest !== 'number' || !Number.isInteger(latest) || typeof key !== 'number' || !Number.isInteger(key) || key >= latest) state.latestResponseStep = key;
      }
      const events = stepUpdate(update, state);
      for (const event of events) {
        if (event.type !== 'step') continue;
        const checklist = event.kind === 'plan' && event.info?.op === 'todo';
        if (!checklist && Number.isInteger(update.step_index)) {
          event.key = String(update.step_index);
        }
      }
      return events;
    }
    case 'result':
      return resultEvents(record, state);
    case 'error':
      return failureEvents('agy', record.error ?? record);
    case 'rate_limit':
    case 'usage_limit':
      return [limitEvent('agy', record.limit ?? record.usage ?? record)];
    default:
      return [unknownStep(record)];
  }
}

async function command(platform: HostPlatform, opts: Pick<AgentOptions, 'command'>) {
  return (await locateCli(platform, 'agy', { command: opts.command })).command;
}

export function buildAcpArgs(opts: AgentOptions) {
  const permission = opts.minimal ? 'read' : permissionPreset(opts.permission);
  const args = ['acp', '--include-default-customizations=false'];
  if (permission === 'edit' && !opts.protectWrites) args.push('--dangerously-skip-permissions');
  else args.push('--sandbox');
  args.push('--add-dir=' + opts.cwd);
  const extraDirs = new Set<string>();
  for (const dir of opts.additionalDirs ?? []) {
    if (dir && dir !== opts.cwd) extraDirs.add(dir);
  }
  if (opts.artifactOutput && permission !== 'read' && opts.artifactOutput !== opts.cwd) extraDirs.add(opts.artifactOutput);
  for (const dir of extraDirs) args.push('--add-dir=' + dir);
  return args;
}

/** The CLI reads its compaction limit only from the environment; `env` keeps the inherited variables on every host. */

export function launchCommand(cmd: string, args: string[], opts: AgentOptions): [string, string[]] {
  return limitsContext(opts)
    ? ['/usr/bin/env', [`AGY_CLI_AUTO_COMPACT_OVERRIDE=${AUTO_COMPACT_TOKENS.agy}`, cmd, ...args]] : [cmd, args];
}

export function useAcp(opts: AgentOptions, platform: HostPlatform) {
  if (canAsk(opts)) return true;
  return !opts.remote && platform?.kind !== 'fake';
}

export function run(platform: HostPlatform, opts: AgentOptions) {
  if (useAcp(opts, platform)) {
    const model = agyModel(opts.model, opts.effort, opts.modelVariants);
    return runAgent(platform, { ...opts, model, interactiveRpc: true }, 'agy', async (host, options) =>
      launchCommand(await command(host, options), buildAcpArgs(options), options), parseLine);
  }
  return runAgent(platform, { ...opts, interactiveRpc: false }, 'agy', async (host, options) =>
    launchCommand(await command(host, options), buildArgs(options), options), parseLine, opts.minimal ? undefined : { initial: userLine(opts.prompt), encode: userLine });
}

/** Pre-warm an idle agy stream-json process before the user sends a prompt. */
export function prewarm(platform: HostPlatform, opts: AgentOptions) {
  if (useAcp(opts, platform)) return Promise.resolve(false);
  return prewarmAgent(platform, opts, 'agy', async (host, options) =>
    launchCommand(await command(host, options), buildArgs(options), options), parseLine);
}

/** Re-attach to a persistent turn started with `opts.sessionKey`. */
export function attach(platform: HostPlatform, opts: AgentOptions) {
  return attachAgent(platform, opts, 'agy', parseLine);
}

export function listModels(platform?: HostPlatform, options?: ModelOptions) {
  return catalog('agy', platform, options);
}

export async function listUsage(platform: HostPlatform, options: Pick<AgentOptions, 'command'> = {}) {
  const result = await platform.proc.run(await command(platform, options), ['usage'], { timeout: 30_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Kuota Antigravity gagal dimuat.');
  return result.stdout.split(/\r?\n/).flatMap(line => {
    const used = /\b(?:used|terpakai)\b/i.test(line);
    const remaining = /\b(?:remaining|sisa)\b/i.test(line);
    const percent = line.match(/(\d+(?:\.\d+)?)\s*%/);
    const count = used || remaining ? (line.match(/\b\d+(?:\s*\/\s*\d+)+\b/g) ?? [])
      .map(value => value.split('/').map(Number)).find(parts => parts.length === 2 && parts[1] > 0) : null;
    const fraction = percent ? Number(percent[1]) / 100
      : count ? count[0] / count[1] : NaN;
    if (!Number.isFinite(fraction) || fraction > 1) return [];
    const reset = line.match(/\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:\d{2})/i)?.[0];
    const utilization = used ? fraction : 1 - fraction;
    return [limitEvent('agy', { utilization, resetsAt: reset, status: 'allowed' })];
  });
}
