import { canAsk } from './interactive-process.js';
import { normalizeTodos, planStep } from '../plans.js';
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

export function userLine(text) {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n`;
}

export function buildArgs(opts) {
  const args = opts.minimal
    ? [`-p=${opts.prompt}`, '--output-format', 'stream-json', '--disable-slash-commands', `--add-dir=${opts.cwd}`]
    : ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', `--add-dir=${opts.cwd}`];
  const permission = permissionPreset(opts.permission);
  if (opts.artifactOutput && permission !== 'read') args.push(`--add-dir=${opts.artifactOutput}`);
  const network = opts.networkAccess === true && canGrantTurnNetwork({ ...opts, agent: 'agy' });
  if (opts.minimal) {
    args.push(`--settings=${JSON.stringify({ agentMode: '', permissions: { allow: [], deny: PLAN_DENY } })}`);
  } else if (permission === 'read') {
    const allow = network ? ['read_url(*)'] : [];
    args.push('--sandbox', `--settings=${JSON.stringify({ agentMode: '', permissions: { allow, deny: PLAN_DENY } })}`);
  } else {
    const allow = [...AUTO_COMMAND_RULES];
    if (network) {
      args.push('--sandbox');
      allow.push('read_url(*)');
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
 * @param {any} state
 * @param {string} key parent step key
 * @param {string} base snapshot text for the parent step
 * @returns {string}
 */
function subagentDetail(state, key, base) {
  const parts = [base];
  for (const [conversation, owner] of state.subagentSteps ?? []) {
    const text = state.subagentText?.get(conversation);
    if (owner.key === key && text) parts.push(`${state.subagentLabels?.get(conversation) ?? 'Subagen'}:\n${text}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

function stepUpdate(update, state) {
  const type = typeof update.step_type === 'string' ? update.step_type.toLowerCase() : '';
  if (type === 'subagent') {
    const subagents = update.subagent_info?.subagents;
    const byConversation = state.subagentSteps ??= new Map();
    const labels = state.subagentLabels ??= new Map();
    const bases = state.subagentBase ??= new Map();
    const descriptions = Array.isArray(subagents) ? subagents.flatMap(agent => {
      const name = agent?.role ?? agent?.type_name;
      const description = agent?.result ?? agent?.initial_prompt;
      return [name, description].filter(value => typeof value === 'string' && value).join(': ');
    }).join('\n') : '';
    const parent = { ...step('tool', 'Subagen', descriptions, stepState(update.state)), background: true };
    if (Array.isArray(subagents) && Number.isInteger(update.step_index)) {
      const key = String(update.step_index);
      parent.key = key;
      bases.set(key, descriptions);
      subagents.forEach((agent, index) => {
        if (typeof agent?.conversation_id !== 'string') return;
        byConversation.set(agent.conversation_id, parent);
        labels.set(agent.conversation_id, `${agent?.role ?? agent?.type_name ?? 'Subagen'} ${index + 1}`);
      });
      parent.detail = subagentDetail(state, key, descriptions);
    }
    return [parent];
  }
  if (type === 'agent_response') {
    const responses = state.responses ??= new Map();
    const key = update.step_index ?? 'response';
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
    const key = update.step_index ?? seen.size;
    if (seen.has(key)) return [];
    seen.add(key);
    if (seen.size === 1) return [];
    if (state.pendingInput?.length) {
      const added = state.pendingInput.shift();
      state.needsTextBreak = Boolean(state.sawText);
      return [step('input', 'Pesan tambahan', added.text || '', 'done', added.id ? /** @type {import('../step-info.js').StepInfo} */ ({ inputId: added.id }) : undefined)];
    }
    return [];
  }
  if (['system_message', 'checkpoint'].includes(type)) return [];
  const tool = update.tool_info ?? update.tool_call ?? update.tool ?? {};
  const name = typeof tool.name === 'string' ? tool.name
    : typeof update.tool_name === 'string' ? update.tool_name : '';
  const category = `${type} ${name}`.toLowerCase();
  const params = tool.parameters ?? tool.arguments ?? tool.input ?? {};
  const error = update.error ?? tool.error;
  const status = error ? 'error' : stepState(update.state);
  const detail = error?.message ?? error ?? update.output ?? tool.output ?? update.text_delta
    ?? update.text ?? update.command ?? update.path ?? params.CommandLine ?? params.TargetFile
    ?? params.AbsolutePath ?? params.Path ?? update.content ?? params;
  if (/think|reasoning/.test(category)) return [step('thinking', 'Penalaran', detail, status)];
  if (/plan|todo|update_steps/.test(category)) {
    if (status === 'error') return [step('tool', toolLabel(name) || 'Rencana', detail, status)];
    let output = detail;
    if (typeof output === 'string') {
      try { output = JSON.parse(output); } catch { /* Plain-text tool output. */ }
    }
    const items = Array.isArray(output) ? output : output?.items ?? output?.todos ?? output?.steps ?? output?.Todos
      ?? update.items ?? update.todos ?? update.steps ?? params.items ?? params.todos ?? params.Todos ?? params.steps;
    const todos = normalizeTodos(items);
    if (!todos && name === 'update_steps') return [];
    return todos ? [planStep(todos, state.sessionId)] : [step('plan', 'Rencana', detail, status)];
  }
  const info = agyStepInfo(name, params);
  if (/command|terminal|shell/.test(category)) {
    const index = update.step_index;
    const backgroundCommands = state.backgroundCommands ??= new Set();
    if (Number.isInteger(index) && (Number(params.WaitMsBeforeAsync) > 0 || params.IsDaemon === true)) backgroundCommands.add(index);
    const background = backgroundCommands.has(index);
    if (status !== 'running') backgroundCommands.delete(index);
    return [{ ...step('command', toolLabel(name) || 'Perintah', detail, status, info), ...(background ? { background: true } : {}) }];
  }
  if (/file|patch|directory|grep/.test(category)) return [step('file', toolLabel(name) || 'File', detail, status, info)];
  if (/tool|search|browser/.test(category)) return [step('tool', toolLabel(name) || 'Alat', detail, status)];
  return [unknownStep(update)];
}

function resultEvents(record, state) {
  const result = record.result ?? record;
  const stepUsage = [...(state.usageByStep?.values() ?? [])];
  const contextTokens = state.usageByStep?.get(state.latestResponseStep)?.inputTokens;
  state.usageByStep?.clear();
  state.latestResponseStep = undefined;
  const turnUsage = stepUsage.reduce((total, event) => ({
    input_tokens: total.input_tokens + event.inputTokens,
    output_tokens: total.output_tokens + event.outputTokens,
    cache_write_tokens: total.cache_write_tokens + (event.cacheWriteTokens ?? 0),
    cache_read_tokens: total.cache_read_tokens + (event.cacheReadTokens ?? 0),
    thinking_tokens: total.thinking_tokens + (event.thinkingTokens ?? 0),
  }), { input_tokens: 0, output_tokens: 0, cache_write_tokens: 0, cache_read_tokens: 0, thinking_tokens: 0 });
  // A partial breakdown cannot describe the whole turn.
  if (stepUsage.some(event => event.cacheWriteTokens === undefined)) delete turnUsage.cache_write_tokens;
  if (stepUsage.some(event => event.cacheReadTokens === undefined)) delete turnUsage.cache_read_tokens;
  const useStepTotal = Boolean((result.num_turns > 1 && stepUsage.length) || (!result.usage && stepUsage.length));
  const usage = useStepTotal ? turnUsage : result.usage ?? null;
  /** @type {import('./common.js').AgentEvent[]} */
  const events = [
    ...sessionEvent(state, result.conversation_id ?? record.conversation_id),
    ...usageEvent(usage, { inputIncludesCache: useStepTotal, contextTokens }),
  ];
  for (const denial of Array.isArray(result.denied_actions) ? result.denied_actions : []) {
    if (!denial || typeof denial !== 'object') continue;
    const action = String(denial.action ?? '');
    events.push(deniedEvent({
      tool: denial.display_name ?? denial.tool ?? action, path: denial.path ?? denial.file ?? denial.target,
      write: /write|edit|create|delete|file_change/i.test(action) || undefined,
    }));
  }
  if (typeof result.status === 'string' && /^(success|completed|ok)$/i.test(result.status)) {
    const response = typeof result.response === 'string' ? result.response : '';
    if (!state.sawText && !response.trim() && result.denied_actions?.length) {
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
    code: result.error?.code ?? result.code ?? result.status,
    message: result.error?.message ?? result.error ?? result.message ?? result.response,
    resetsAt: result.resetsAt, utilization: result.utilization,
  }));
  return [...events, { type: 'done', status }];
}

export function parseLine(line, state = {}) {
  const record = parseRecord(line);
  if (!record) return [];
  const event = record.event ?? (record.status && Object.hasOwn(record, 'conversation_id') ? 'result' : undefined);
  const update = record.step_update ?? record;
  const parentConversation = state.sessionId ?? state.parentConversation;
  // Terminal records carry their conversation in `result`, or at the top level for error and limit records.
  const source = event === 'result' ? (record.result?.conversation_id ?? record.conversation_id) : update.conversation_id;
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
      const response = (record.result ?? record).response;
      if (typeof response === 'string' && response.trim() && !deltas.has(source)) deltas.set(source, response.slice(0, 8_000));
    } else {
      return [];
    }
    return [{ ...parent, detail: subagentDetail(state, parent.key, state.subagentBase?.get(parent.key) ?? '') }];
  }
  if (event === 'step_update' && update.step_type === 'user_input' && !state.backgroundOnly) {
    const inputs = state.observedAgyInputs ??= new Set();
    if (!inputs.has(update.step_index)) state.awaitingUserInput = false;
    if (Number.isInteger(update.step_index)) inputs.add(update.step_index);
  }
  if (state.awaitingUserInput || state.backgroundOnly) {
    if (event !== 'step_update' || !(update.step_type === 'subagent' || state.backgroundCommands?.has(update.step_index))) return [];
  }
  switch (event) {
    case 'init':
      return sessionEvent(state, record.conversation_id ?? record.init?.conversation_id);
    case 'step_update': {
      const [usage] = usageEvent(update.usage, { inputIncludesCache: false });
      const key = update.step_index ?? 'latest';
      if (usage) (state.usageByStep ??= new Map()).set(key, usage);
      if (update.step_type === 'agent_response') {
        const latest = state.latestResponseStep;
        if (!Number.isInteger(latest) || !Number.isInteger(key) || key >= latest) state.latestResponseStep = key;
      }
      const events = /** @type {any[]} */ (stepUpdate(update, state));
      for (const event of events) {
        const checklist = event.kind === 'plan' && event.info?.op === 'todo';
        if (event.type === 'step' && !checklist && Number.isInteger(update.step_index)) {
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

async function command(platform, opts) {
  return absoluteCommand(opts.command ?? `${await platform.fs.home()}/.local/bin/agy`);
}

export function buildAcpArgs(opts) {
  const permission = opts.minimal ? 'read' : permissionPreset(opts.permission);
  const args = ['acp', '--include-default-customizations=false'];
  if (permission === 'edit' && !opts.protectWrites) args.push('--dangerously-skip-permissions');
  else args.push('--sandbox');
  args.push('--add-dir=' + opts.cwd);
  if (opts.artifactOutput && permission !== 'read') args.push('--add-dir=' + opts.artifactOutput);
  return args;
}

/** The CLI reads its compaction limit only from the environment; `env` keeps the inherited variables on every host. */
/** @returns {[string, string[]]} */
export function launchCommand(cmd, args, opts) {
  return limitsContext(opts)
    ? ['/usr/bin/env', [`AGY_CLI_AUTO_COMPACT_OVERRIDE=${AUTO_COMPACT_TOKENS.agy}`, cmd, ...args]] : [cmd, args];
}

export function useAcp(opts, platform) {
  if (canAsk(opts)) return true;
  return !opts.remote && platform?.kind !== 'fake';
}

export function run(platform, opts) {
  if (useAcp(opts, platform)) {
    const model = agyModel(opts.model, opts.effort, opts.modelVariants);
    return runAgent(platform, { ...opts, model, interactiveRpc: true }, 'agy', async (host, options) =>
      launchCommand(await command(host, options), buildAcpArgs(options), options), parseLine);
  }
  return runAgent(platform, { ...opts, interactiveRpc: false }, 'agy', async (host, options) =>
    launchCommand(await command(host, options), buildArgs(options), options), parseLine, opts.minimal ? undefined : { initial: userLine(opts.prompt), encode: userLine });
}

/** Pre-warm an idle agy stream-json process before the user sends a prompt. */
export function prewarm(platform, opts) {
  if (useAcp(opts, platform)) return Promise.resolve(false);
  return prewarmAgent(platform, opts, 'agy', async (host, options) =>
    launchCommand(await command(host, options), buildArgs(options), options), parseLine);
}

/** Re-attach to a persistent turn started with `opts.sessionKey`. */
export function attach(platform, opts) {
  return attachAgent(platform, opts, 'agy', parseLine);
}

export function listModels(platform, options) {
  return catalog('agy', platform, options);
}

export async function listUsage(platform, options = {}) {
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
