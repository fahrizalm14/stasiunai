// Normalize the notifications of one Codex app-server turn into agent events.
import { codexAppItemInfo } from '../step-info.js';
import { step, toolLabel } from './common.js';
import { compactStep } from './context-limit.js';
import { createCodexBackground } from './codex-app-background.js';
import { prCreationInfo } from './pr-output.js';

import { finite, record, records, text, type CliRecord } from './cli-data.js';
import type { AgentEvent, StepEvent } from './common.js';
import type { RpcFinish, RpcId } from './interactive-protocols.js';
const lines = (...items: unknown[]) => items.map(text).filter(Boolean).join('\n');
const STEP_KINDS: Partial<Record<string, StepEvent['kind']>> = { commandExecution: 'command', fileChange: 'file', mcpToolCall: 'tool', webSearch: 'tool', reasoning: 'thinking' };
const SILENT_ITEMS = new Set(['agentMessage', 'reasoning', 'userMessage', 'plan']);

function itemTitle(item: CliRecord, kind: StepEvent['kind']) {
  if (item.type === 'webSearch') return toolLabel('web_search');
  if (item.type === 'mcpToolCall') return toolLabel(item.tool) || 'Alat MCP';
  return text(item.command) || (kind === 'file' ? 'Perubahan file' : kind === 'thinking' ? 'Penalaran' : 'Perintah');
}

function itemDetail(item: CliRecord) {
  if (item.type === 'mcpToolCall') return item.error ?? item.result ?? item.arguments;
  if (item.type === 'reasoning') return Array.isArray(item.summary) ? item.summary.map(text).filter(Boolean).join('\n\n') : '';
  return lines(item.aggregatedOutput, item.query, records(item.changes).map(change => text(change.path)).join('\n'));
}

/** `finish(done, true)` ends the reply but keeps the process; `finish(null)` then closes it. */
export function codexAppEvents({ emit, tools, publishPlan, finish, fail, resolved, refused }: {
  emit: (event: AgentEvent) => void;
  tools: Map<string, CliRecord>;
  publishPlan: (items: unknown) => void;
  finish: RpcFinish;
  fail: (error: unknown) => void;
  resolved: (requestId: RpcId) => void;
  refused: (item: CliRecord) => void;
}) {
  let session: string | undefined;
  let turn: string | undefined;
  let ended = false;
  let outputLength = 0;
  const background = createCodexBackground(emit, () => {
    if (ended && !background.size) finish(null);
  });

  function append(delta: string) {
    if (!delta) return;
    outputLength += delta.length;
    emit({ type: 'text', delta });
  }

  function message(id: string, item: CliRecord, complete: boolean) {
    const previous = tools.get(id);
    if (!complete && outputLength) append('\n');
    const offset = finite(previous?.offset) ? previous.offset : outputLength;
    tools.set(id, { ...item, offset });
    if (item.phase === 'final_answer') emit({ type: 'text', delta: '', answerOffset: offset });
    const streamed = text(previous?.streamed);
    if (complete && typeof item.text === 'string' && item.text.startsWith(streamed)) {
      append(item.text.slice(streamed.length));
    }
  }

  function itemEvent(item: CliRecord, complete: boolean) {
    const id = text(item.id);
    if (!id) return;
    if (!complete && !SILENT_ITEMS.has(text(item.type))) background.release(id);
    if (background.item(item)) return;
    // After the reply only background work may change; anything else has no place in the finished answer.
    if (ended && item.type !== 'commandExecution') return;
    if (item.type === 'agentMessage') return message(id, item, complete);
    tools.set(id, item);
    if (item.type === 'contextCompaction') {
      emit(compactStep(id, { state: complete ? 'done' : 'running' }));
      return;
    }
    const kind = typeof item.type === 'string' && Object.hasOwn(STEP_KINDS, item.type) ? STEP_KINDS[item.type] : undefined;
    if (!kind) return;
    const failed = ['failed', 'declined'].includes(text(item.status)) || Boolean(item.exitCode);
    const state = complete ? failed ? 'error' : 'done' : 'running';
    const info = prCreationInfo(codexAppItemInfo(item), text(item.command), item.aggregatedOutput,
      kind === 'command' && complete && !failed && item.exitCode === 0);
    const event = { ...step(kind, itemTitle(item, kind), itemDetail(item), state, info), key: id,
      ...(item.type === 'mcpToolCall' && item.server && item.tool
        ? { mcp: { server: text(item.server), tool: text(item.tool), args: record(item.arguments), callId: id } } : {}) };
    if (kind === 'command') background.command(event);
    else emit(event);
    if (item.type === 'fileChange' && state === 'error') refused(item);
  }

  function usage({ total, last, modelContextWindow }: CliRecord) {
    const { inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens } = record(total);
    if (!finite(inputTokens) || !finite(outputTokens)) return;
    const contextTokens = record(last).inputTokens;
    emit({ type: 'usage', inputTokens, outputTokens,
      ...(finite(cachedInputTokens) ? { cacheReadTokens: cachedInputTokens } : {}),
      // Reasoning is part of the cumulative key used to locate this turn in the rollout.
      ...(finite(reasoningOutputTokens) && reasoningOutputTokens > 0 ? { thinkingTokens: reasoningOutputTokens } : {}),
      ...(finite(contextTokens) && contextTokens > 0 ? { contextTokens } : {}),
      ...(finite(modelContextWindow) && modelContextWindow > 0 ? { contextWindow: modelContextWindow } : {}),
    });
  }

  function complete(result: CliRecord) {
    if (result?.status === 'failed') return fail(result.error);
    if (result?.status === 'interrupted') return finish({ type: 'done', status: 'stopped' });
    // Background steps must be known before the reply ends, or the turn would settle them as finished.
    background.release();
    ended = true;
    finish({ type: 'done', status: 'success' }, background.size > 0);
  }

  return {
    open(id: string) { session = id; },
    turnStarted(id: unknown) { turn = text(id) || undefined; },
    turnId: () => turn,
    abandon: background.abandon.bind(background),
    /** Whether a request belongs to the main thread and the active turn. */
    owns: (params: CliRecord) => params.threadId === session && (!turn || params.turnId === turn),

    notify(method: string, p: CliRecord) {
      if (p.threadId !== session) {
        if (background.knows(text(p.threadId))) background.notify(method, p);
        return;
      }
      if (turn && p.turnId && p.turnId !== turn) return;
      if (method === 'item/started' || method === 'item/completed') return itemEvent(record(p.item), method === 'item/completed');
      if (method === 'serverRequest/resolved' && (typeof p.requestId === 'string' || finite(p.requestId))) return resolved(p.requestId);
      if (ended) return;
      if (method === 'turn/started' && !turn) turn = text(record(p.turn).id) || undefined;
      if (method === 'turn/plan/updated') publishPlan(p.plan);
      if (method === 'thread/tokenUsage/updated') usage(record(p.tokenUsage));
      if (method === 'item/agentMessage/delta' && typeof p.itemId === 'string' && p.itemId) {
        const item = tools.get(p.itemId) ?? {};
        item.streamed = text(item.streamed) + text(p.delta);
        tools.set(p.itemId, item);
        append(text(p.delta));
      }
      const completed = record(p.turn);
      if (method === 'turn/completed' && typeof completed.status === 'string' && (!turn || completed.id === turn)) complete(completed);
    },
  };
}
