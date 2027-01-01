import { expect, test } from 'bun:test';
import { createConversationService } from '../../src/core/conversations.js';
import { openStore } from '../../src/core/store/repo.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { canAutoAsk } from '../../src/ui/auto-ask.js';
import { createConversation, createStore, type ChatMessage } from '../../src/ui/state.js';
import { createTaskFeatures, type TaskFeaturesDeps } from '../../src/ui/task-wiring.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { withStoreDir } from '../store/fixture.js';
import { withDOM } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { chatMessage, partial } from './partial-fixtures.js';
import { requireValue, until } from './retry-fixture.js';

const AUTO_BLOCK = '```stasiunai-permission\nauto\n```';
const DENIED: AgentEvent = { type: 'denied', tool: 'Write', path: '/work/a/a.md', write: true };

interface Run { options: AgentOptions; release: (events?: AgentEvent[]) => void }

/** The real queue, turns and store behind the app's own wiring, with a gated fake agent. */
async function app(dir: string, agent: AgentId = 'claude') {
  const node = createNodePlatform();
  const repo = await openStore(node, { dir });
  const chats = createConversationService(node, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  const runs: Run[] = [];
  const toasts: string[] = [];
  const platform = makePartialPlatform({ kind: 'bridge' });
  let tasks: ReturnType<typeof createTaskFeatures>;
  const turns = createChatTurns({
    store, getPlatform: () => platform, getChats: () => chats, scheduleFrame: queueMicrotask,
    getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    startTurn: async function* (_platform, _agent, options) {
      const gate = Promise.withResolvers<AgentEvent[]>();
      runs.push({ options, release: (events = []) => gate.resolve(events) });
      yield { type: 'session', sessionId: 'session-1' };
      yield* await gate.promise;
      yield { type: 'done', status: 'success' };
    },
    onTurnSettled: (conv, _agent, message, info) => tasks.onTurnSettled(conv, message, info),
  });
  tasks = createTaskFeatures({
    store, getTurns: () => turns, getPlatform: () => platform,
    persistence: partial<TaskFeaturesDeps['persistence']>({ getRepo: () => repo, getChatsService: () => chats }),
    quota: partial<TaskFeaturesDeps['quota']>({ status: () => ({ state: 'available' }) as ReturnType<TaskFeaturesDeps['quota']['status']> }),
  });
  tasks.setToast(text => { toasts.push(text); });
  const conv = createConversation({
    cwd: '/work/a', activeAgent: agent, activeModel: 'm', activeEffort: 'low', activePermission: 'read-only',
  });
  store.state.conversations.push(conv);
  store.state.activeConversationId = conv.id;
  return { tasks, conv, runs, toasts };
}

for (const agent of ['claude', 'agy'] as const) {
  for (const [name, events] of [
    ['a refused write', [{ type: 'text', delta: 'Terhalang.' }, DENIED]],
    ['a permission block', [{ type: 'text', delta: `Perlu izin.\n\n${AUTO_BLOCK}` }]],
  ] as [string, AgentEvent[]][]) {
    test(`${agent}: ${name} in Plan continues in Tanya before queued messages, once`, () => withDOM(() => withStoreDir(async dir => {
      const { tasks, conv, runs, toasts } = await app(dir, agent);
      await tasks.queue.submit(conv, { prompt: 'Simpan ringkasan' });
      await until(() => runs.length === 1, 'plan run');
      await tasks.queue.submit(conv, { prompt: 'Pesan berikutnya' });
      runs[0].release(events);
      await until(() => runs.length === 2, 'ask run');
      expect(runs[1].options).toMatchObject({ permission: 'ask', sessionId: 'session-1' });
      expect(runs[1].options.prompt).toContain('belum menyetujui tindakan apa pun');
      expect(conv.activePermission).toBe('read-only');
      await until(() => toasts.length === 1, 'toast');
      expect(toasts[0]).toContain('mode Tanya');
      // A refusal inside the Tanya turn must not start another switch.
      runs[1].release([DENIED]);
      await until(() => runs.length === 3, 'queued message');
      expect(runs[2].options.prompt).toContain('Pesan berikutnya');
      runs[2].release();
      await until(() => !conv.running, 'finished');
      expect(runs).toHaveLength(3);
    })));
  }
}

test('codex keeps the manual card', () => withDOM(() => withStoreDir(async dir => {
  const { tasks, conv, runs } = await app(dir, 'codex');
  await tasks.queue.submit(conv, { prompt: 'Simpan ringkasan' });
  await until(() => runs.length === 1, 'plan run');
  runs[0].release([{ type: 'text', delta: AUTO_BLOCK }]);
  await until(() => !conv.running, 'settled');
  await Bun.sleep(30);
  expect(runs).toHaveLength(1);
  expect(conv.messages.at(-1)?.blocked).toMatchObject({ state: 'blocked', actions: ['change-permission'] });
})));

test('a switch that is not accepted brings the manual card back', () => withDOM(() => withStoreDir(async dir => {
  const { tasks, conv, runs, toasts } = await app(dir);
  await tasks.queue.submit(conv, { prompt: 'Simpan ringkasan' });
  await until(() => runs.length === 1, 'plan run');
  // The chat is archived while its turn still runs, so nothing new may be queued.
  conv.archived = true;
  runs[0].release([DENIED]);
  await until(() => !conv.running && !tasks.queue.isRecovering(conv.id), 'settled');
  const message = requireValue(conv.messages.at(-1), 'answer');
  expect(message.blocked?.state).toBe('blocked');
  expect(message.status).toBe('done');
  expect(toasts).toEqual([]);
})));

test('only a Plan block that Tanya can ask about switches by itself', () => {
  const message = (fields: Partial<ChatMessage> = {}, tool = 'Write') => chatMessage({
    id: 'a1', role: 'assistant', agent: 'claude', status: 'done', text: 'Terhalang.',
    retryContext: { agent: 'claude', prompt: 'x', permission: 'read-only', cwd: '/p' },
    blocked: { state: 'blocked', source: 'preset', agent: 'claude', permission: 'read-only', tool, path: null, write: true,
      message: 'Plan', actions: ['change-permission'] },
    ...fields,
  });
  const context = requireValue(message().retryContext, 'context');
  expect(canAutoAsk(message(), 'bridge')).toBe(true);
  expect(canAutoAsk(message({ mcpIssue: { canRetry: true, auto: true } }), 'bridge')).toBe(true);
  expect(canAutoAsk(message({}, 'ExitPlanMode'), 'bridge')).toBe(false);
  expect(canAutoAsk(message({ text: `\`\`\`stasiunai-plan-document\n# Rencana\n\`\`\`\n\n${AUTO_BLOCK}` }), 'bridge')).toBe(false);
  expect(canAutoAsk(message({ question: { status: 'pending', prompt: 'A?', options: [] } }), 'bridge')).toBe(false);
  expect(canAutoAsk(message({ networkIssue: { canRetry: true } }), 'bridge')).toBe(false);
  expect(canAutoAsk(message({ status: 'error' }), 'bridge')).toBe(false);
  expect(canAutoAsk(message({ retryContext: { ...context, permission: 'ask' } }), 'bridge')).toBe(false);
  expect(canAutoAsk(message({ retryContext: { ...context, agent: 'agy', remote: true } }), 'bridge')).toBe(false);
});
