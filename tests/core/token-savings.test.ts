import { expect, test } from 'bun:test';
import { restoreAgyHistoryUsage } from '../../src/core/agents/agy-usage.js';
import { buildArgs, parseLine } from '../../src/core/agents/claude.js';
import { withCodexContext } from '../../src/core/agents/codex-context.js';
import { CLAUDE_CACHE_TTL_MS, pinnedModel, rememberModel, settleModelPin } from '../../src/core/agents/model-pin.js';
import { warmPoolKey } from '../../src/core/agents/warm-pool.js';
import type { AgentEvent } from '../../src/core/agents/common.js';
import type { UsageEvent } from '../../src/core/agents/stream-state.js';
import { mockExecResult, mockPlatform } from '../platform/mock.js';

async function* eventStream(events: AgentEvent[]) {
  for (const event of events) yield event;
}

test('stored Antigravity ACP turns count cached input once; other rows stay as they are', () => {
  const acp = { agent: 'agy', usage: { inputTokens: 2981, cacheReadTokens: 14308, cacheWriteTokens: 0, outputTokens: 5, contextWindow: 1048576 } };
  const stream = { agent: 'agy', usage: { inputTokens: 34018, cacheReadTokens: 14821, outputTokens: 5 } };
  const claude = { agent: 'claude', usage: { inputTokens: 10, cacheReadTokens: 4, outputTokens: 1, contextWindow: 200000 } };
  const user: { role: string; agent?: string | null; usage?: Partial<Omit<UsageEvent, 'type'>> | null } = { role: 'user' };
  const once = restoreAgyHistoryUsage([acp, stream, claude, user]);
  expect((once[0] as { usage?: Partial<UsageEvent> }).usage).toMatchObject({ inputTokens: 17289, cacheReadTokens: 14308, usageScope: 'turn' });
  expect(once.slice(1)).toEqual([stream, claude, user]);
  expect(restoreAgyHistoryUsage(once)).toEqual(once);
  expect(acp.usage.inputTokens).toBe(2981);
});

test('a resumed Claude session keeps the exact model of its alias while the cache is alive', () => {
  const conv = {};
  const turn = { agent: 'claude', sessionId: 's1', model: 'opus' };
  const session = parseLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'claude-opus-5-5' }), {})[0];
  expect(session).toEqual({ type: 'session', sessionId: 's1', model: 'claude-opus-5-5' });
  if (session.type !== 'session') throw new Error('Expected session event');
  rememberModel(conv, { sessionId: 's1', model: 'opus', resolved: session.model }, 0);
  expect(pinnedModel(conv, turn, 1000)).toBe('claude-opus-5-5');
  settleModelPin(conv, 'done', 5000);
  expect(pinnedModel(conv, turn, 4000 + CLAUDE_CACHE_TTL_MS)).toBe('claude-opus-5-5');
  expect(pinnedModel(conv, turn, 5000 + CLAUDE_CACHE_TTL_MS)).toBeUndefined();
  expect(pinnedModel(conv, { ...turn, model: 'sonnet' }, 5001)).toBeUndefined();
  expect(pinnedModel(conv, { ...turn, sessionId: undefined }, 5001)).toBeUndefined();
  settleModelPin(conv, 'error', 6000);
  expect(pinnedModel(conv, turn, 6001)).toBeUndefined();

  const opts = { cwd: '/w', prompt: 'x', sessionId: 's1', model: 'opus' };
  const args = buildArgs({ ...opts, pinnedModel: 'claude-opus-5-5' });
  expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'claude-opus-5-5']);
  // A warm process started from the alias still serves the pinned turn.
  expect(warmPoolKey('claude', '/w', { ...opts, pinnedModel: 'claude-opus-5-5' })).toBe(warmPoolKey('claude', '/w', opts));
});

const sessionId = '01a28842-8e8c-7ed1-be79-a29f85bde52e';
const counts = (input_tokens: number, output_tokens: number, cached_input_tokens: number) => ({ type: 'token_count', info: {
  total_token_usage: { input_tokens, output_tokens, cached_input_tokens }, last_token_usage: { input_tokens: 21000 }, model_context_window: 475000,
} });

/** Usage recorded for a turn that ended with `status`, given the rollout payloads of the last turn. */
async function endedUsage(
  lastTurn: Array<Record<string, unknown>>,
  { status = 'stopped', startedAt = Date.now() }: { status?: 'success' | 'error' | 'stopped'; startedAt?: number } = {},
) {
  const at = (time: number, payloads: Array<Record<string, unknown>>) => payloads.map(payload =>
    JSON.stringify({ timestamp: new Date(time).toISOString(), type: 'event_msg', payload }));
  const stdout = [
    ...at(startedAt - 60_000, [{ type: 'task_started' }, counts(80000, 500, 60000), { type: 'task_complete' }]),
    ...at(startedAt, lastTurn),
  ].join('\n');
  const platform = mockPlatform({
    fs: { home: async () => '/fixture' },
    proc: { run: async cmd => mockExecResult({ code: 0, stdout: cmd.endsWith('/find') ? '/fixture/log' : stdout }) },
  });
  const events = await Array.fromAsync(withCodexContext(platform, { cwd: '/fixture', prompt: '', sessionId }, eventStream([{ type: 'done', status }])));
  expect(events.at(-1)).toEqual({ type: 'done', status });
  return events.length > 1 ? events[0] : null;
}

test('a stopped or failed Codex turn records its own usage from the rollout', async () => {
  const turn = [{ type: 'task_started' }, counts(101000, 700, 78000)];
  const expected = { type: 'usage', usageScope: 'turn', inputTokens: 21000, outputTokens: 200, cacheReadTokens: 18000, contextTokens: 21000 };
  expect(await endedUsage([...turn, { type: 'turn_aborted' }])).toMatchObject(expected);
  expect(await endedUsage(turn, { status: 'error' })).toMatchObject(expected);
});

test('a stopped Codex turn never takes usage from an earlier turn', async () => {
  expect(await endedUsage([])).toBeNull();
  expect(await endedUsage([{ type: 'task_started' }, { type: 'turn_aborted' }])).toBeNull();
  const stale = [{ type: 'task_started' }, counts(101000, 700, 78000), { type: 'turn_aborted' }];
  expect(await endedUsage(stale, { startedAt: Date.now() - 3_600_000 })).toBeNull();
});
