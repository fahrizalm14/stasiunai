import { parseRecord, usageEvent } from './common.js';

const SESSION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const TIMEOUT_MS = 2_000;

// Match the record envelope so that tool output containing JSON never enters the parser.
const TURN_RECORD = String.raw`^[[:space:]]*\{[[:space:]]*("timestamp"[[:space:]]*:[[:space:]]*"[^"]+"[[:space:]]*,[[:space:]]*)?("ordinal"[[:space:]]*:[[:space:]]*[0-9]+[[:space:]]*,[[:space:]]*)?"type"[[:space:]]*:[[:space:]]*"event_msg"[[:space:]]*,[[:space:]]*"payload"[[:space:]]*:[[:space:]]*\{[[:space:]]*"type"[[:space:]]*:[[:space:]]*"(task_started|turn_started|token_count|task_complete|turn_complete|turn_aborted)"`;

function sameUsage(total, usage) {
  const [recorded] = usageEvent(total);
  return recorded?.inputTokens === usage.inputTokens
    && recorded.outputTokens === usage.outputTokens
    && (recorded.cacheReadTokens ?? 0) === (usage.cacheReadTokens ?? 0)
    && (recorded.cacheWriteTokens ?? 0) === (usage.cacheWriteTokens ?? 0)
    && (recorded.thinkingTokens ?? 0) === (usage.thinkingTokens ?? 0);
}

/** Codex exec reports cumulative thread usage without a turn ID. Match that usage at completion. */
function rolloutContext(source, usage) {
  let insideTurn = false;
  let info;
  let threadTotal;
  let match;
  let matches = 0;
  for (const line of source.split(/\r?\n/)) {
    const record = parseRecord(line);
    if (record?.type !== 'event_msg') continue;
    const { payload } = record;
    switch (payload?.type) {
      case 'task_started':
      case 'turn_started':
        insideTurn = true;
        info = undefined;
        break;
      case 'token_count':
        if (payload.info?.total_token_usage) {
          threadTotal = payload.info.total_token_usage;
          if (insideTurn) info = payload.info;
        }
        break;
      case 'task_complete':
      case 'turn_complete':
        if (insideTurn && sameUsage(threadTotal, usage)) {
          matches += 1;
          match = info;
        }
        insideTurn = false;
        break;
      case 'turn_aborted':
        insideTurn = false;
        break;
    }
  }
  const contextTokens = match?.last_token_usage?.input_tokens;
  if (matches !== 1 || !Number.isFinite(contextTokens) || contextTokens <= 0) return undefined;
  const contextWindow = match.model_context_window;
  return {
    contextTokens,
    ...(Number.isFinite(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
  };
}

/** @param {import('../../platform/contract.js').Platform} platform */
async function readContext(platform, sessionId, usage) {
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
    return records.code === 0 && !records.truncated ? rolloutContext(records.stdout, usage) : undefined;
  } catch {
    // Rollouts can be disabled or unavailable on the host.
    return undefined;
  }
}

/** Enrich usage before the consumer persists the successful turn, including host replays. */
export async function* withCodexContext(platform, opts, events) {
  let sessionId = opts.sessionId;
  let usage;
  for await (const event of events) {
    if (event.type === 'session') sessionId = event.sessionId;
    if (event.type === 'usage') usage = event;
    if (event.type === 'done' && event.status === 'success' && usage && !opts.minimal && !opts.signal?.aborted) {
      const context = await readContext(platform, sessionId, usage);
      if (context && !opts.signal?.aborted) yield { ...usage, ...context };
    }
    yield event;
  }
}
