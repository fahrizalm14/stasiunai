import { normalizeTodos, planStep } from '../plans.js';
import {
  absoluteCommand, failureEvents, limitEvent, parseRecord, permissionPreset, runAgent, sessionEvent,
  snapshotDelta, step, stepState, terminalStatus, unknownStep, usageEvent,
} from './common.js';
import { agyStepInfo } from '../step-info.js';
import { agyModel, listModels as catalog, mapEffort } from './models.js';

// Headless agy auto-denies shell commands that no rule allows, and `--mode plan`
// only writes a plan, so presets grant commands through session settings (SPEC §4).
const READ_COMMANDS = ['ls', 'cat', 'head', 'tail', 'wc', 'find', 'rg', 'grep', 'pwd',
  'git status', 'git diff', 'git log', 'git show'];
const DEV_COMMANDS = ['bun test', 'node --check', 'npm test'];

/** @param {string[]} commands */
export function allowRules(commands) {
  // `*` alone misses some multi-argument paths in agy 1.5.30; `**` matches them (verified by probe).
  return commands.flatMap((cmd) => [`command(${cmd})`, `command(${cmd} *)`, `command(${cmd} **)`]);
}

export function buildArgs(opts) {
  const args = [`-p=${opts.prompt}`, '--output-format', 'stream-json', '--disable-slash-commands', `--add-dir=${opts.cwd}`];
  const permission = permissionPreset(opts.permission);
  if (opts.minimal) {
    args.push(`--settings=${JSON.stringify({ permissions: { allow: [] } })}`);
  } else if (permission === 'full') {
    args.push('--dangerously-skip-permissions');
  } else {
    const commands = permission === 'read' ? READ_COMMANDS : [...READ_COMMANDS, ...DEV_COMMANDS];
    if (permission !== 'read') args.push('--mode', 'accept-edits');
    args.push(`--settings=${JSON.stringify({ permissions: { allow: allowRules(commands) } })}`);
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

function stepUpdate(update, state) {
  const type = typeof update.step_type === 'string' ? update.step_type.toLowerCase() : '';
  if (type === 'agent_response') {
    const responses = state.responses ??= new Map();
    const key = update.step_index ?? 'response';
    if (typeof update.text_delta === 'string' && update.text_delta) {
      responses.set(key, (responses.get(key) ?? '') + update.text_delta);
      state.sawText = true;
      return [{ type: 'text', delta: update.text_delta }];
    }
    const events = snapshotDelta(responses, key, update.text ?? update.response);
    state.sawText ||= events.length > 0;
    return events;
  }
  if (['user_input', 'system_message', 'checkpoint'].includes(type)) return [];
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
  if (/plan|todo/.test(category)) {
    if (status === 'error') return [step('tool', name || 'Rencana', detail, status)];
    const items = Array.isArray(detail) ? detail : detail?.items ?? detail?.todos ?? detail?.steps
      ?? params.items ?? params.todos ?? params.Todos;
    const todos = normalizeTodos(items);
    return todos ? [planStep(todos, state.sessionId)] : [step('plan', 'Rencana', detail, status)];
  }
  const info = agyStepInfo(name, params);
  if (/command|terminal|shell/.test(category)) return [step('command', name || 'Perintah', detail, status, info)];
  if (/file|patch|directory|grep/.test(category)) return [step('file', name || 'File', detail, status, info)];
  if (/tool|search|browser/.test(category)) return [step('tool', name || 'Alat', detail, status)];
  return [unknownStep(update)];
}

function resultEvents(record, state) {
  const result = record.result ?? record;
  const stepUsage = [...(state.usageByStep?.values() ?? [])];
  const turnUsage = stepUsage.reduce((total, event) => ({
    input_tokens: total.input_tokens + event.inputTokens,
    output_tokens: total.output_tokens + event.outputTokens,
    cache_write_tokens: total.cache_write_tokens + (event.cacheWriteTokens ?? 0),
    cache_read_tokens: total.cache_read_tokens + (event.cacheReadTokens ?? 0),
    thinking_tokens: total.thinking_tokens + (event.thinkingTokens ?? 0),
  }), { input_tokens: 0, output_tokens: 0, cache_write_tokens: 0, cache_read_tokens: 0, thinking_tokens: 0 });
  const usage = result.num_turns > 1 && stepUsage.length ? turnUsage
    : result.usage ?? (stepUsage.length ? turnUsage : null);
  const contextTokens = stepUsage.length > 1 ? stepUsage.at(-1)?.inputTokens : undefined;
  const events = [
    ...sessionEvent(state, result.conversation_id ?? record.conversation_id),
    ...usageEvent(usage, { contextTokens }),
  ];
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
  switch (record.event ?? (record.status && Object.hasOwn(record, 'conversation_id') ? 'result' : undefined)) {
    case 'init':
      return sessionEvent(state, record.conversation_id ?? record.init?.conversation_id);
    case 'step_update': {
      const update = record.step_update ?? record;
      const [usage] = usageEvent(update.usage);
      if (usage) (state.usageByStep ??= new Map()).set(update.step_index ?? 'latest', usage);
      const events = stepUpdate(update, state);
      for (const event of events) {
        if (event.type === 'step' && event.kind !== 'plan' && Number.isInteger(update.step_index)) {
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

export function run(platform, opts) {
  return runAgent(platform, opts, 'agy', async (host, options) => [
    await command(host, options), buildArgs(options),
  ], parseLine);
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
