import { expect, test } from 'bun:test';
import { createInternalTask, type InternalTaskDeps } from '../../src/ui/internal-task.js';
import { createUsageLedger, summarizeUsage, type AttemptRecord } from '../../src/core/usage-ledger.js';
import { createMemoryServices } from '../../src/ui/memory-services.js';
import type { AgentEvent } from '../../src/core/types.js';
import { makePartialPlatform } from './editor-platform-fixture.js';

const platform = makePartialPlatform();

type ScriptStep = AgentEvent | { type: 'error'; message: string; code?: string } | ((signal?: AbortSignal) => void | Promise<void>);

/** A fake CLI stream: each step is an event, or a function that waits for the abort signal. */
function fakeStart(scripts: ScriptStep[][]): NonNullable<InternalTaskDeps['start']> {
  let call = 0;
  return (_platform, _agent, params) => {
    const script = scripts[call];
    call += 1;
    return (async function* stream() {
      for (const step of script) {
        if (typeof step === 'function') await step(params.signal);
        else yield step as AgentEvent;
      }
    })();
  };
}

const waitForAbort = (signal?: AbortSignal): Promise<void> => new Promise<void>(resolve => {
  if (!signal || signal.aborted) resolve();
  else signal.addEventListener('abort', () => resolve(), { once: true });
});

function taskWith(scripts: ScriptStep[][], options: Partial<InternalTaskDeps> = {}) {
  const ledger = createUsageLedger();
  const task = createInternalTask({
    getPlatform: () => platform,
    getConfig: async () => ({ agent: 'codex', model: 'gpt-reserve', effort: 'low' }),
    start: fakeStart(scripts),
    onRecord: record => ledger.add(record),
    ...options,
  });
  return { task, ledger };
}

test('a failed attempt that reported usage still counts; the retry adds on top (220 input, 15 output)', async () => {
  const { task, ledger } = taskWith([
    [{ type: 'usage', inputTokens: 100, outputTokens: 5 }, { type: 'error', message: 'Gagal di tengah' }],
    [{ type: 'usage', inputTokens: 120, outputTokens: 10 }, { type: 'text', delta: 'Hasil.' }, { type: 'done', status: 'success' }],
  ]);
  await expect(task('prompt pertama', undefined, { kind: 'handoff', conversationId: 'chat-1' })).rejects.toThrow('Gagal di tengah');
  expect(await task('prompt kedua', undefined, { kind: 'handoff', conversationId: 'chat-1' })).toBe('Hasil.');

  const records = ledger.list('chat-1');
  expect(records.map(record => record.status)).toEqual(['error', 'success']);
  const totals = summarizeUsage(records);
  expect(totals).toMatchObject({ calls: 2, reportedCalls: 2, unreportedCalls: 0, inputTokens: 220, outputTokens: 15 });
  expect(totals.byStatus).toEqual({ error: 1, success: 1 });
});

test('attempts without reported usage stay unknown instead of counting as zero', async () => {
  const { task, ledger } = taskWith([[{ type: 'text', delta: 'Ringkasan.' }, { type: 'done', status: 'success' }]]);
  await task('prompt', undefined, { kind: 'extract', conversationId: 'chat-2' });
  const [record] = ledger.list('chat-2');
  expect(record.reportedUsage).toBe(false);
  expect(record.inputTokens).toBeNull();
  expect(record.outputTokens).toBeNull();
  expect(summarizeUsage([record])).toMatchObject({ calls: 1, reportedCalls: 0, unreportedCalls: 1, inputTokens: 0 });
});

test('an empty answer is recorded as empty and returned as an empty string', async () => {
  const { task, ledger } = taskWith([[{ type: 'done', status: 'success' }]]);
  expect(await task('prompt', undefined, { kind: 'handoff', conversationId: 'chat-3' })).toBe('');
  expect(ledger.list('chat-3')[0].status).toBe('empty');
});

test('a cancelled attempt is recorded as cancelled and keeps the usage it reported', async () => {
  const controller = new AbortController();
  const { task, ledger } = taskWith([[
    { type: 'usage', inputTokens: 40, outputTokens: 2 },
    () => { controller.abort(); },
    () => waitForAbort(controller.signal),
  ]]);
  await expect(task('prompt', controller.signal, { kind: 'extract', conversationId: 'chat-4' })).rejects.toThrow();
  const [record] = ledger.list('chat-4');
  expect(record.status).toBe('cancelled');
  expect(record.inputTokens).toBe(40);
});

test('a timed out attempt is recorded as timeout without waiting for the production limit', async () => {
  const { task, ledger } = taskWith([[signal => waitForAbort(signal)]], { timeoutMs: 10 });
  await expect(task('prompt', undefined, { kind: 'handoff', conversationId: 'chat-5' })).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(ledger.list('chat-5')[0].status).toBe('timeout');
});

test('a stream that ends after the timeout without a done event is a timeout, not an empty success', async () => {
  const { task, ledger } = taskWith([[
    { type: 'text', delta: 'Sebagian' },
    async signal => { await waitForAbort(signal); },
  ]], { timeoutMs: 10 });
  await expect(task('prompt', undefined, { kind: 'handoff', conversationId: 'chat-6' })).rejects.toThrow();
  expect(ledger.list('chat-6')[0].status).toBe('timeout');
});

test('records hold counts and usage only, never the prompt or the answer', async () => {
  const secret = 'PROMPT_RAHASIA_UJI';
  const { task, ledger } = taskWith([[
    { type: 'usage', inputTokens: 7, outputTokens: 3 },
    { type: 'text', delta: 'JAWABAN_UJI' },
    { type: 'done', status: 'success' },
  ]]);
  await task(`${secret} isi`, undefined, { kind: 'handoff', conversationId: 'chat-7' });
  const serialized = JSON.stringify(ledger.list('chat-7'));
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain('JAWABAN_UJI');
});

function makeRecord(conversationId: string, inputTokens: number, outputTokens = 1): AttemptRecord {
  return {
    kind: 'handoff', conversationId, agent: 'codex', model: 'gpt-reserve', effort: 'low',
    status: 'success', reportedUsage: true, inputTokens, outputTokens,
    cacheReadTokens: null, cacheWriteTokens: null, thinkingTokens: null, durationMs: 10,
  };
}

test('usage ledger accepts initial records, replaces safely, and caps at 500 entries', () => {
  const initial = [makeRecord('chat-a', 10, 2), makeRecord('chat-b', 20, 4)];
  const ledger = createUsageLedger(initial);
  expect(ledger.list('chat-a')).toHaveLength(1);
  expect(ledger.list()).toHaveLength(2);

  // Exercise runtime guard against corrupted non-array input.
  ledger.replace('not-an-array' as unknown as AttemptRecord[]);
  expect(ledger.list()).toHaveLength(2);

  const many = Array.from({ length: 505 }, (_, i) => makeRecord('chat-c', i + 1, 1));
  ledger.replace(many);
  const kept = ledger.list();
  expect(kept).toHaveLength(500);
  expect(kept[0].inputTokens).toBe(6);
  expect(kept.at(-1)?.inputTokens).toBe(505);
});

test('memory services hydrate persisted internalUsageLedger:v1 records from repo settings', async () => {
  const saved = [makeRecord('chat-persisted', 120, 15), makeRecord('chat-other', 30, 5)];
  const repo = {
    getSetting: async (key: string, fallback?: unknown) => (key === 'internalUsageLedger:v1' ? saved : fallback),
    setSetting: async () => {},
  };
  const memory = createMemoryServices({
    getPlatform: () => platform,
    getRepo: () => repo,
    isDemo: () => true,
  });
  expect(memory.services()).not.toBeNull();
  await new Promise(resolve => setTimeout(resolve, 0));

  expect(memory.internalUsage('chat-persisted')).toMatchObject({
    calls: 1, reportedCalls: 1, inputTokens: 120, outputTokens: 15,
  });
  expect(memory.internalUsage('chat-other')).toMatchObject({
    calls: 1, reportedCalls: 1, inputTokens: 30, outputTokens: 5,
  });
});
