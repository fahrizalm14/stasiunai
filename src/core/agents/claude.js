import {
  failureEvents, limitEvent, parseRecord, permissionPreset, runAgent, sessionEvent,
  step, terminalStatus, unknownStep, usageEvent,
} from './common.js';
import { claudeStepInfo } from '../step-info.js';
import { listModels as catalog, mapEffort } from './models.js';

const modes = { read: 'plan', edit: 'acceptEdits', full: 'bypassPermissions' };

export function buildArgs(opts) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-mode', modes[permissionPreset(opts.permission)]];
  if (opts.sessionId) args.push('--resume', opts.sessionId);
  if (opts.model) args.push('--model', opts.model);
  const effort = mapEffort('claude', opts.effort);
  if (effort) args.push('--effort', effort);
  return [...args, '--', opts.prompt];
}

function claudeTool(block, state) {
  const name = typeof block.name === 'string' ? block.name : 'Aktivitas agen';
  const kind = /^(bash|shell|terminal)$/.test(name.toLowerCase()) ? 'command'
    : /^(read|write|edit|multiedit|notebookedit|glob|grep)$/i.test(name) ? 'file'
      : /plan|todo/i.test(name) ? 'plan' : 'tool';
  state.tools ??= new Map();
  if (block.id && state.tools.has(block.id)) return [];
  const detail = block.input?.command ?? block.input?.file_path ?? block.input;
  if (block.id) state.tools.set(block.id, { kind, name });
  return [step(kind, name, detail, 'running', claudeStepInfo(name, block.input))];
}

function textMessage(state, id) {
  const messages = state.textMessages ??= new Map();
  if (!messages.has(id)) messages.set(id, { partials: new Map(), nextSnapshot: 0 });
  return messages.get(id);
}

function messageBlocks(record, state, role) {
  const { message } = record;
  const blocks = Array.isArray(message?.content) ? message.content : [];
  if (role === 'assistant' && record.uuid) {
    const snapshots = state.assistantSnapshots ??= new Set();
    if (snapshots.has(record.uuid)) return [];
    snapshots.add(record.uuid);
  }
  return blocks.flatMap(block => {
    if (!block || typeof block !== 'object') return [];
    if (role === 'assistant') {
      if (block.type === 'text') {
        const entry = textMessage(state, message.id ?? state.messageId);
        // Verbose assistant records contain one completed block at a time.
        const streamed = [...entry.partials.values()][entry.nextSnapshot++] ?? '';
        const text = typeof block.text === 'string' ? block.text : '';
        const delta = text.startsWith(streamed) ? text.slice(streamed.length) : '';
        state.sawText ||= Boolean(delta);
        return delta ? [{ type: 'text', delta }] : [];
      }
      if (block.type === 'tool_use' || block.type === 'server_tool_use') return claudeTool(block, state);
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        return [step('thinking', 'Penalaran', block.thinking)];
      }
      return [unknownStep(block)];
    }
    if (block.type === 'tool_result') {
      const tool = state.tools?.get(block.tool_use_id);
      return [step(tool?.kind ?? 'tool', tool?.name ?? 'Hasil alat', block.content,
        block.is_error ? 'error' : 'done')];
    }
    return [];
  });
}

function partial(event, state) {
  switch (event?.type) {
    case 'message_start':
      state.messageId = event.message?.id ?? state.messageId;
      return [];
    case 'content_block_start':
    case 'content_block_delta': {
      if (event.type === 'content_block_start' && event.content_block?.type !== 'text') return [];
      if (event.type === 'content_block_delta' && event.delta?.type && event.delta.type !== 'text_delta') return [];
      const text = event.content_block?.text ?? event.delta?.text;
      if (typeof text !== 'string') return [];
      const key = event.index ?? 0;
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

export function parseLine(line, state = {}) {
  const record = parseRecord(line);
  if (!record) return [];
  switch (record.type) {
    case 'system':
      if (record.subtype === 'init') return sessionEvent(state, record.session_id);
      if (['commands_changed', 'post_turn_summary', 'status', 'thinking_tokens', 'task_summary'].includes(record.subtype)) return [];
      return [unknownStep(record)];
    case 'stream_event':
      return partial(record.event, state);
    case 'assistant':
    case 'user':
      return record.error ? failureEvents('claude', {
        code: record.error?.code ?? record.error,
        message: record.error?.message ?? record.message?.content?.[0]?.text,
      }) : messageBlocks(record, state, record.type);
    case 'rate_limit_event': {
      const info = record.rate_limit_info ?? {};
      const window = info.unifiedWindows?.[info.rateLimitType ?? 'five_hour'] ?? {};
      const event = limitEvent('claude', { ...window, ...info });
      if (info.unifiedWindows && typeof info.unifiedWindows === 'object') {
        const windows = {};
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
      return [event];
    }
    case 'error':
      return failureEvents('claude', record.error ?? record);
    case 'result': {
      const failed = record.is_error || record.errors?.length || (typeof record.subtype === 'string' && record.subtype.startsWith('error'));
      const terminal = record.terminal_reason ?? record.stop_reason ?? record.subtype;
      const stopped = terminalStatus(terminal) === 'stopped';
      const events = [...sessionEvent(state, record.session_id), ...usageEvent(record.usage)];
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
      return [...events, { type: 'done', status: 'success' }];
    }
    default:
      return [unknownStep(record)];
  }
}

export function run(platform, opts) {
  return runAgent(platform, opts, 'claude', async (host, options) => [
    options.command ?? `${await host.fs.home()}/.local/bin/claude`, buildArgs(options),
  ], parseLine);
}

export function listModels() {
  return catalog('claude');
}
