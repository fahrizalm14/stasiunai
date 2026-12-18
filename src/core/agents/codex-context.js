import { parseRecord } from './common.js';

const SESSION_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const TIMEOUT_MS = 2_000;

/** Read the final request's input size from the latest completed turn in this rollout. */
function rolloutContext(source) {
  let context;
  let completed = false;
  for (const line of source.split(/\r?\n/)) {
    const record = parseRecord(line);
    if (record?.type !== 'event_msg') continue;
    const { payload } = record;
    switch (payload?.type) {
      case 'task_started':
      case 'turn_started':
        context = undefined;
        completed = false;
        break;
      case 'token_count': {
        if (completed) break;
        const tokens = payload.info?.last_token_usage?.input_tokens;
        const window = payload.info?.model_context_window;
        if (Number.isFinite(tokens) && tokens > 0) {
          context = { contextTokens: tokens };
          if (Number.isFinite(window) && window > 0) context.contextWindow = window;
        }
        break;
      }
      case 'task_complete':
      case 'turn_complete':
        completed = true;
        break;
      case 'turn_aborted':
        context = undefined;
        completed = false;
        break;
    }
  }
  return completed ? context : undefined;
}

/** @param {import('../../platform/contract.js').Platform} platform */
async function readContext(platform, sessionId) {
  if (!SESSION_ID.test(sessionId ?? '')) return undefined;
  try {
    const home = await platform.fs.home();
    const result = await platform.proc.run('/usr/bin/find', [
      `${home}/.codex/sessions`, '-type', 'f', '-name', `rollout-*-${sessionId}.jsonl`, '-print',
    ], { timeout: TIMEOUT_MS });
    const paths = result.stdout.trim().split('\n');
    if (result.code !== 0 || paths.length !== 1 || !paths[0]) return undefined;
    const tail = await platform.proc.run('/usr/bin/tail', ['-n', '400', paths[0]], { timeout: TIMEOUT_MS });
    return tail.code === 0 ? rolloutContext(tail.stdout) : undefined;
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
      const context = await readContext(platform, sessionId);
      if (context && !opts.signal?.aborted) yield { ...usage, ...context };
    }
    yield event;
  }
}
