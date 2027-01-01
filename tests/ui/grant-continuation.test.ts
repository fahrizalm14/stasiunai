import { expect, test } from 'bun:test';
import { continuationNote, continuationPrompt, readContinuation } from '../../src/core/continuation.js';
import type { AgentId } from '../../src/core/types.js';
import { grantContinuation } from '../../src/ui/grant-continuation.js';
import { createConversation } from '../../src/ui/state.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { withStoreDir } from '../store/fixture.js';
import { chatMessage } from './partial-fixtures.js';
import { requireValue, setup, until } from './retry-fixture.js';

const AGENTS: [AgentId, string][] = [['claude', 'sonnet'], ['codex', 'gpt'], ['agy', 'gemini']];
const GRANTS = [
  { grant: 'auto', overrides: { permission: 'edit' } },
  { grant: 'ask', overrides: { permission: 'ask' } },
  { grant: 'network', overrides: { networkAccess: true } },
  { grant: 'mcp', overrides: { mcpAccess: true } },
] as const;
const PROMPT = 'Audit modul pembayaran XYZ-417';

/** A chat whose first turn has ended and waits for a permission grant. */
async function blockedChat(dir: string, agent: AgentId, model: string) {
  const env = await setup(dir);
  const conv = env.chat({ activeAgent: agent, activeModel: model, activeEffort: 'medium' });
  await env.queue.submit(conv, { prompt: PROMPT });
  await until(() => env.runs.length === 1, 'first run');
  env.runs[0].release([{ type: 'text', delta: 'Sebagian hasil.' }]);
  await until(() => !conv.running, 'first done');
  const message = requireValue(conv.messages.findLast(item => item.role === 'assistant'), 'answer');
  // Mark the answer the way the three grants find it: a Plan block, a network failure and an unloaded MCP.
  message.blocked = {
    state: 'blocked', tool: 'Plan', path: '', folder: '/work/a', permission: 'read-only',
    source: 'preset', agent, write: false, message: 'Perlu izin', actions: ['change-permission'],
  };
  message.networkIssue = { canRetry: true };
  message.mcpIssue = { canRetry: true };
  return { ...env, conv, message };
}

for (const [agent, model] of AGENTS) {
  for (const { grant, overrides } of GRANTS) {
    test(`${agent} ${grant}: one click continues the session once, without the original prompt`, () => withStoreDir(async dir => {
      const { queue, runs, conv, message } = await blockedChat(dir, agent, model);
      const results = await Promise.all([queue.retry(conv, message, overrides), queue.retry(conv, message, overrides)]);
      expect(results.filter(Boolean)).toHaveLength(1);
      await until(() => runs.length === 2, 'continuation');
      expect(runs[1].options.sessionId).toBe('session-1');
      expect(runs[1].options.prompt).toStartWith(continuationPrompt({ grant }));
      expect(runs[1].options.prompt).not.toContain(PROMPT);
      expect(conv.messages.findLast(item => item.role === 'user')?.text).toBe(continuationNote({ grant }));
      expect(conv.messages.some(item => item.text === 'Sebagian hasil.')).toBe(true);
      runs[1].release();
      await until(() => !conv.running, 'continued');
      expect(runs).toHaveLength(2);
    }));

    test(`${agent} ${grant}: a missing session gets the original prompt instead`, () => withStoreDir(async dir => {
      const { queue, runs, conv, message } = await blockedChat(dir, agent, model);
      delete conv.sessions[agent];
      expect(await queue.retry(conv, message, overrides)).toBe(true);
      await until(() => runs.length === 2, 'restarted');
      expect(runs[1].options.sessionId).toBeUndefined();
      expect(runs[1].options.prompt).toStartWith(PROMPT);
      expect(runs[1].options.prompt).not.toContain('Lanjutkan dari titik terakhir');
      runs[1].release();
      await until(() => !conv.running, 'done');
    }));

    test(`${agent} ${grant}: retrying a failed continuation still knows the original goal after reload`, () => withStoreDir(async dir => {
      const { queue, runs, conv, message, repo } = await blockedChat(dir, agent, model);
      expect(await queue.retry(conv, message, overrides)).toBe(true);
      await until(() => runs.length === 2, 'continuation');
      runs[1].release([{ type: 'error', code: 'ECLI', message: 'gagal' }, { type: 'done', status: 'error' }]);
      await until(() => !conv.running, 'failed');
      const failed = requireValue((await repo.listMessages(conv.id)).map(mapStoredMessage).at(-1), 'failed');
      expect(failed.retryContext?.prompt).toBe(PROMPT);
      expect(await queue.retry(conv, failed)).toBe(true);
      await until(() => runs.length === 3, 'ordinary retry');
      expect(runs[2].options.prompt).toStartWith(PROMPT);
      runs[2].release();
      await until(() => !conv.running, 'done');
    }));
  }
}

test('a turn that failed before any output resends the original request to the existing session', () => withStoreDir(async dir => {
  const { queue, runs, chat } = await setup(dir);
  const conv = chat({ activeAgent: 'codex', activeModel: 'gpt', activePermission: 'ask' });
  await queue.submit(conv, { prompt: 'Permintaan lama' });
  await until(() => runs.length === 1, 'first run');
  runs[0].release([{ type: 'text', delta: 'Selesai.' }]);
  await until(() => !conv.running, 'first done');
  await queue.submit(conv, { prompt: PROMPT });
  await until(() => runs.length === 2, 'second run');
  runs[1].release([{ type: 'error', code: 'ECLI', message: 'Could not resolve host: api.example' }]);
  await until(() => !conv.running, 'second failed');
  const failed = requireValue(conv.messages.at(-1), 'failed answer');
  expect(failed.networkIssue).toEqual({ canRetry: true });
  expect(await queue.retry(conv, failed, { networkAccess: true })).toBe(true);
  await until(() => runs.length === 3, 'approved run');
  expect(runs[2].options).toMatchObject({ sessionId: 'session-1', networkAccess: true });
  expect(runs[2].options.prompt).toStartWith(PROMPT);
  runs[2].release();
  await until(() => !conv.running, 'done');
}));

test('the continuation names the blocked step and, for an older answer, the request', () => {
  const blocked = chatMessage({
    id: 'a1', role: 'assistant', denials: [{ tool: 'WebFetch', path: 'https://example.test', web: true, write: false }],
  });
  const conv = createConversation({});
  conv.messages = [blocked];
  expect(grantContinuation(conv, blocked, { networkAccess: true }, PROMPT))
    .toEqual({ grant: 'network', step: 'WebFetch https://example.test' });
  conv.messages.push(chatMessage({ id: 'a2', role: 'assistant' }));
  expect(grantContinuation(conv, blocked, { mcpAccess: true }, PROMPT))
    .toEqual({ grant: 'mcp', step: `permintaan "${PROMPT}"` });
});

test('only a well-formed stored continuation is read back', () => {
  expect(readContinuation('{"grant":"mcp"}')).toEqual({ grant: 'mcp' });
  for (const value of [null, '{', '{"grant":"full"}', 3]) expect(readContinuation(value)).toBeUndefined();
});
