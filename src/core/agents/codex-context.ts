import { finite, record as object, text, type CliRecord } from './cli-data.js';
import type { AgentEvent, AgentOptions, Platform } from './common.js';
import type { UsageEvent } from './stream-state.js';

type Usage = Partial<Omit<UsageEvent, 'type'>>;
type HistoryRow = { agent?: string | null; usage?: Usage | null; codexSessionId?: string | null };

import { parseRecord, pickUsage, usageEvent } from './common.js';

const SESSION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const TIMEOUT_MS = 2_000;

// Match the record envelope so that tool output containing JSON never enters the parser.
const TURN_RECORD = String.raw`^[[:space:]]*\{[[:space:]]*("timestamp"[[:space:]]*:[[:space:]]*"[^"]+"[[:space:]]*,[[:space:]]*)?("ordinal"[[:space:]]*:[[:space:]]*[0-9]+[[:space:]]*,[[:space:]]*)?"type"[[:space:]]*:[[:space:]]*"event_msg"[[:space:]]*,[[:space:]]*"payload"[[:space:]]*:[[:space:]]*\{[[:space:]]*"type"[[:space:]]*:[[:space:]]*"(task_started|turn_started|token_count|task_complete|turn_complete|turn_aborted)"`;

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'thinkingTokens'] as const;

function usageKey(usage: Usage) {
  return TOKEN_FIELDS.map(field => usage[field] ?? 0).join(':');
}

function turnUsage(total: Usage, baseline: Usage | undefined, info: CliRecord): UsageEvent | null {
  const usage: UsageEvent = { type: 'usage', usageScope: 'turn', inputTokens: 0, outputTokens: 0 };
  for (const field of TOKEN_FIELDS) {
    const count = (total[field] ?? 0) - (baseline?.[field] ?? 0);
    if (!Number.isSafeInteger(count) || count < 0) return null;
    if (total[field] !== undefined || baseline?.[field] !== undefined) usage[field] = count;
  }
  const contextTokens = object(info.last_token_usage).input_tokens;
  const contextWindow = info.model_context_window;
  if (finite(contextTokens) && contextTokens > 0) usage.contextTokens = contextTokens;
  if (finite(contextWindow) && contextWindow > 0) usage.contextWindow = contextWindow;
  return usage;
}

/**
 * Index completed turns by the cumulative counts Codex exec reports. Duplicate totals are ambiguous.
 * `open` is the last turn when it never completed: Codex reports no usage for a stopped turn.
 */
function indexRolloutUsage(source: string) {
  const turns = new Map<string, UsageEvent | null>();
  let insideTurn = false;
  let info: CliRecord | undefined;
  let baseline: Usage | undefined;
  let total: Usage | undefined;
  let startedAt = NaN;
  let open: { startedAt: number; usage: UsageEvent | null } | null = null;
  for (const line of source.split(/\r?\n/)) {
    const record = parseRecord(line);
    if (record?.type !== 'event_msg') continue;
    const payload = object(record.payload);
    switch (payload?.type) {
      case 'task_started':
      case 'turn_started':
        insideTurn = true;
        startedAt = Date.parse(text(record.timestamp));
        open = null;
        baseline = total;
        info = undefined;
        break;
      case 'token_count': {
        const infoPayload = object(payload.info);
        const [reported] = usageEvent(infoPayload.total_token_usage);
        if (reported) {
          total = reported;
          if (insideTurn) {
            info = infoPayload;
            open = { startedAt, usage: turnUsage(total, baseline, info) };
          }
        }
        break;
      }
      case 'task_complete':
      case 'turn_complete':
        if (insideTurn && total) {
          const key = usageKey(total);
          turns.set(key, turns.has(key) || !info ? null : turnUsage(total, baseline, info));
        }
        insideTurn = false;
        open = null;
        break;
      case 'turn_aborted':
        insideTurn = false;
        break;
    }
  }
  return { turns, open };
}

function matchedUsage(index: ReturnType<typeof indexRolloutUsage> | undefined, reported: Usage) {
  const usage = index?.turns.get(usageKey(reported));
  // Some CLI versions include a zero cache-write count only in turn.completed.
  return usage && {
    ...(reported.cacheWriteTokens === 0 ? { cacheWriteTokens: 0 } : {}),
    ...usage,
  };
}

async function readRolloutUsage(platform: Platform, sessionId?: string | null) {
  if (!SESSION_ID.test(sessionId ?? '')) return undefined;
  try {
    const home = await platform.fs.home();
    const result = await platform.proc.run('/usr/bin/find', [
      `${home}/.codex/sessions`, '-type', 'f', '-name', `rollout-*-${sessionId}.jsonl`, '-print',
    ], { timeout: TIMEOUT_MS });
    const paths = result.stdout.trim().split('\n');
    if (result.code !== 0 || result.truncated || paths.length !== 1 || !paths[0]) return undefined;
    const records = await platform.proc.run('/usr/bin/grep', ['-E', TURN_RECORD, '--', paths[0]], {
      timeout: TIMEOUT_MS,
    });
    return records.code === 0 && !records.truncated ? indexRolloutUsage(records.stdout) : undefined;
  } catch {
    // Rollouts can be disabled or unavailable on the host.
    return undefined;
  }
}

/** Correct legacy usage when opening history, reading each session rollout at most once. */
export async function restoreCodexHistoryUsage<Row extends HistoryRow>(platform: Platform, messages: Row[]): Promise<Row[]> {
  const indexes = new Map<string | null | undefined, Awaited<ReturnType<typeof readRolloutUsage>>>();
  const restored = [];
  for (const row of messages) {
    if (row.agent !== 'codex' || !row.usage || row.usage.usageScope === 'turn') {
      restored.push(row);
      continue;
    }
    const { codexSessionId, usage } = row;
    if (!indexes.has(codexSessionId)) {
      indexes.set(codexSessionId, await readRolloutUsage(platform, codexSessionId));
    }
    restored.push({
      ...row,
      usage: pickUsage(matchedUsage(indexes.get(codexSessionId), usage)) ?? { ...usage, usageScope: 'session' },
    });
  }
  return restored;
}

/** Normalize completed Codex usage before persistence, including host replays. */
export async function* withCodexContext(platform: Platform, opts: AgentOptions, events: AsyncIterable<AgentEvent>): AsyncGenerator<AgentEvent> {
  let sessionId = opts.sessionId;
  let usage: UsageEvent | undefined;
  // Rollout timestamps come from the same clock; the margin covers rounding.
  const startedAt = Date.now() - 1_000;
  for await (const event of events) {
    if (event.type === 'session') sessionId = event.sessionId;
    if (event.type === 'usage' && !opts.minimal) {
      usage = event;
      yield { ...event, usageScope: 'session' };
      continue;
    }
    if (event.type === 'done' && event.status === 'success' && usage && !opts.signal?.aborted) {
      const index = await readRolloutUsage(platform, sessionId);
      const normalized = matchedUsage(index, usage);
      if (normalized && !opts.signal?.aborted) {
        yield { ...normalized, contextTokens: normalized.contextTokens ?? usage.contextTokens,
          contextWindow: normalized.contextWindow ?? usage.contextWindow };
      }
    }
    if (event.type === 'done' && event.status !== 'success' && sessionId && !opts.minimal) {
      const open = (await readRolloutUsage(platform, sessionId))?.open;
      if (open?.usage && open.startedAt >= startedAt) yield open.usage;
    }
    yield event;
  }
}
