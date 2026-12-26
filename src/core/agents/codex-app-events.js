// Normalize the notifications of one Codex app-server turn into agent events.
import { codexAppItemInfo } from '../step-info.js';
import { step, toolLabel } from './common.js';
import { compactStep } from './context-limit.js';
import { createCodexBackground } from './codex-app-background.js';

const text = value => typeof value === 'string' ? value : '';
const lines = (...items) => items.map(text).filter(Boolean).join('\n');
const STEP_KINDS = { commandExecution: 'command', fileChange: 'file', mcpToolCall: 'tool', webSearch: 'tool', reasoning: 'thinking' };
const SILENT_ITEMS = new Set(['agentMessage', 'reasoning', 'userMessage', 'plan']);

function itemTitle(item, kind) {
  if (item.type === 'webSearch') return toolLabel('web_search');
  if (item.type === 'mcpToolCall') return toolLabel(item.tool) || 'Alat MCP';
  return text(item.command) || (kind === 'file' ? 'Perubahan file' : kind === 'thinking' ? 'Penalaran' : 'Perintah');
}

function itemDetail(item) {
  if (item.type === 'mcpToolCall') return item.error ?? item.result ?? item.arguments;
  if (item.type === 'reasoning') return Array.isArray(item.summary) ? item.summary.map(text).filter(Boolean).join('\n\n') : '';
  return lines(item.aggregatedOutput, item.query, item.changes?.map(change => change.path).join('\n'));
}

/**
 * @param {{
 *   emit: (event: any) => void, tools: Map<string, any>, publishPlan: (items: any) => void,
 *   finish: (event: any, hold?: boolean) => void, fail: (error: any) => void,
 *   resolved: (requestId: any) => void, refused: (item: any) => void,
 * }} host `finish(done, true)` ends the reply but keeps the process; `finish(null)` then closes it.
 */
export function codexAppEvents({ emit, tools, publishPlan, finish, fail, resolved, refused }) {
  let session;
  let turn;
  let ended = false;
  let outputLength = 0;
  const background = createCodexBackground(emit, () => {
    if (ended && !background.size) finish(null);
  });

  function append(delta) {
    if (!delta) return;
    outputLength += delta.length;
    emit({ type: 'text', delta });
  }

  function message(item, complete) {
    const previous = tools.get(item.id);
    if (!complete && outputLength) append('\n');
    item.offset = previous?.offset ?? outputLength;
    tools.set(item.id, item);
    if (item.phase === 'final_answer') emit({ type: 'text', delta: '', answerOffset: item.offset });
    if (complete && item.text && item.text.startsWith(previous?.streamed || '')) {
      append(item.text.slice(previous?.streamed?.length || 0));
    }
  }

  function itemEvent(item, complete) {
    if (!item?.id) return;
    if (!complete && !SILENT_ITEMS.has(item.type)) background.release(item.id);
    if (background.item(item)) return;
    // After the reply only background work may change; anything else has no place in the finished answer.
    if (ended && item.type !== 'commandExecution') return;
    if (item.type === 'agentMessage') return message(item, complete);
    tools.set(item.id, item);
    if (item.type === 'contextCompaction') {
      emit(compactStep(item.id, { state: complete ? 'done' : 'running' }));
      return;
    }
    const kind = STEP_KINDS[item.type];
    if (!kind) return;
    const failed = ['failed', 'declined'].includes(item.status) || Boolean(item.exitCode);
    const state = complete ? failed ? 'error' : 'done' : 'running';
    const event = { ...step(kind, itemTitle(item, kind), itemDetail(item), state, codexAppItemInfo(item)), key: item.id };
    if (kind === 'command') background.command(event);
    else emit(event);
    if (item.type === 'fileChange' && state === 'error') refused(item);
  }

  function usage({ total, last, modelContextWindow }) {
    emit({ type: 'usage', inputTokens: total.inputTokens, outputTokens: total.outputTokens,
      cacheReadTokens: total.cachedInputTokens,
      // Reasoning is part of the cumulative key used to locate this turn in the rollout.
      ...(total.reasoningOutputTokens > 0 ? { thinkingTokens: total.reasoningOutputTokens } : {}),
      ...(last?.inputTokens > 0 ? { contextTokens: last.inputTokens } : {}),
      ...(modelContextWindow > 0 ? { contextWindow: modelContextWindow } : {}),
    });
  }

  function complete(result) {
    if (result?.status === 'failed') return fail(result.error);
    if (result?.status === 'interrupted') return finish({ type: 'done', status: 'stopped' });
    // Background steps must be known before the reply ends, or the turn would settle them as finished.
    background.release();
    ended = true;
    finish({ type: 'done', status: 'success' }, background.size > 0);
  }

  return {
    open(id) { session = id; },
    turnStarted(id) { turn = id; },
    turnId: () => turn,
    abandon: background.abandon.bind(background),
    /** Whether a request belongs to the main thread and the active turn. @param {any} params */
    owns: params => params.threadId === session && (!turn || params.turnId === turn),
    /** @param {string} method @param {any} p */
    notify(method, p) {
      if (p.threadId !== session) {
        if (background.knows(p.threadId)) background.notify(method, p);
        return;
      }
      if (turn && p.turnId && p.turnId !== turn) return;
      if (method === 'item/started' || method === 'item/completed') return itemEvent(p.item, method === 'item/completed');
      if (method === 'serverRequest/resolved') return resolved(p.requestId);
      if (ended) return;
      if (method === 'turn/started' && !turn) turn = p.turn?.id;
      if (method === 'turn/plan/updated') publishPlan(p.plan);
      if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.total) usage(p.tokenUsage);
      if (method === 'item/agentMessage/delta') {
        const item = tools.get(p.itemId) ?? {};
        item.streamed = (item.streamed ?? '') + text(p.delta);
        tools.set(p.itemId, item);
        append(text(p.delta));
      }
      if (method === 'turn/completed' && (!turn || p.turn?.id === turn)) complete(p.turn);
    },
  };
}
