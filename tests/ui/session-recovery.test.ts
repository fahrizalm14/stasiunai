import { expect, test } from 'bun:test';
import { createNodePlatform } from '../../src/platform/node.js';
import type { Platform } from '../../src/platform/contract.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import { openStore } from '../../src/core/store/repo.js';
import { createConversationService } from '../../src/core/conversations.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createTaskQueue } from '../../src/ui/task-queue.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { MISSING_SESSION_CODE } from '../../src/core/agents/missing-session.js';
import { withStoreDir } from '../store/fixture.js';
import { requireAll, requireElement, withDOM } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { chatMessage } from './partial-fixtures.js';

const nodePlatform = createNodePlatform();

interface ControlledRun {
  agent: AgentId;
  options: AgentOptions;
  release: (events?: AgentEvent[]) => void;
}

/** A fake CLI whose turns finish when the test releases them. Each run reports a new session id. */
function controlledAgent() {
  const runs: ControlledRun[] = [];
  async function* startTurn(_platform: Platform, agent: AgentId, options: AgentOptions): AsyncGenerator<AgentEvent> {
    const gate = Promise.withResolvers<AgentEvent[]>();
    const run: ControlledRun = { agent, options, release: (events = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) yield { type: 'done', status: options.signal?.aborted ? 'stopped' : 'success' };
  }
  return { runs, startTurn };
}

async function setup(dir: string) {
  const repo = await openStore(nodePlatform, { dir });
  const chats = createConversationService(nodePlatform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const agent = controlledAgent();
  let queue: ReturnType<typeof createTaskQueue>;
  const turns = createChatTurns({
    store, getPlatform: () => makePartialPlatform({ kind: 'bridge' }), getChats: () => chats, startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask, getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => queue.onSettled(conv, message, info),
  });
  queue = createTaskQueue({ store, turns, getRepo: () => repo, getChats: () => chats, quotaState: () => 'available' });
  const chat = () => {
    const conv = createConversation({ cwd: '/work/a', activeModel: 'sonnet', activePermission: 'edit' });
    store.state.conversations.push(conv);
    return conv;
  };
  return { repo, queue, agent, chat };
}

const until = async (check: () => boolean, label: string) => {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};

const STALE = 'session-1';

/** Start a chat with one good reply, then a follow-up that the CLI rejects as a missing session. */
async function chatWithMissingSession(dir: string, errorEvent: Extract<AgentEvent, { type: 'error' }>) {
  const env = await setup(dir);
  const conv = env.chat();
  await env.queue.submit(conv, { prompt: 'satu' });
  await until(() => env.agent.runs.length === 1, 'first run');
  env.agent.runs[0]!.release([{ type: 'text', delta: 'ok' }]);
  await until(() => !conv.running, 'first settled');
  expect(conv.sessions.claude).toBe(STALE);

  await env.queue.submit(conv, { prompt: 'dua' });
  await until(() => env.agent.runs.length === 2, 'resume run');
  expect(env.agent.runs[1]!.options.sessionId).toBe(STALE);
  env.agent.runs[1]!.release([errorEvent, { type: 'done', status: 'error' }]);
  await until(() => !conv.running, 'failed settled');
  const failed = conv.messages.findLast(message => message.role === 'assistant');
  if (!failed) throw new Error('expected failed assistant message');
  return { ...env, conv, failed };
}

test('a missing CLI session starts one fresh session, and the stale id is never resumed again', () => withStoreDir(async dir => {
  const { queue, agent, conv, failed, repo } = await chatWithMissingSession(dir, {
    type: 'error', code: MISSING_SESSION_CODE, message: `No conversation found with session ID: ${STALE}`,
  });
  expect(failed.status).toBe('error');
  expect(failed.error?.code).toBe(MISSING_SESSION_CODE);

  // A plain Coba lagi would resume the stale id. Recovery must drop it first.
  expect(await queue.recoverSession(conv, failed)).toBe(true);
  await until(() => agent.runs.length === 3, 'recovery run');
  expect(agent.runs[2]!.options.sessionId).toBeUndefined();
  expect(agent.runs[2]!.options.prompt).toBe('dua');

  agent.runs[2]!.release([{ type: 'text', delta: 'ok baru' }]);
  await until(() => !conv.running, 'recovery settled');
  expect(conv.sessions.claude).toBe('session-3');

  // The stale session is retired in the store, so reopening the chat cannot resume it.
  expect((await repo.getLastAgentSession(conv.id, 'claude'))?.sessionId).toBe('session-3');
  const latest = await repo.listLatestAgentSessions(conv.id);
  expect(latest.filter(row => row.agent === 'claude').map(row => row.sessionId)).toEqual(['session-3']);

  // The chat already continued from this failure, so a second recovery is refused.
  expect(await queue.recoverSession(conv, failed)).toBe(false);
  expect(agent.runs).toHaveLength(3);
}));

test('the missing-session status and the failed prompt survive a reload', () => withStoreDir(async dir => {
  const { repo, conv } = await chatWithMissingSession(dir, {
    type: 'error', code: MISSING_SESSION_CODE, message: `No conversation found with session ID: ${STALE}`,
  });
  const rows = await repo.listMessages(conv.id);
  const reopened = rows.filter(row => row.role === 'assistant').map(mapStoredMessage).find(message => message.status === 'error');
  expect(reopened?.error?.code).toBe(MISSING_SESSION_CODE);
  expect(reopened?.error?.message).toContain(STALE);
  expect(reopened?.retryContext?.prompt).toBe('dua');
}));

test('a transient failure keeps the normal retry and never starts a new session', () => withStoreDir(async dir => {
  const { queue, agent, conv, failed } = await chatWithMissingSession(dir, {
    type: 'error', code: 'ECLI', message: 'stream disconnected before completion',
  });
  expect(failed.error?.code).toBe('ECLI');
  expect(await queue.recoverSession(conv, failed)).toBe(false);
  expect(agent.runs).toHaveLength(2);
  expect(conv.sessions.claude).toBe(STALE);
}));

test('the message shows the recovery action instead of a plain retry for a missing session', () => withDOM(root => {
  const clicked: string[] = [];
  const message = chatMessage({
    id: 'a', role: 'assistant', agent: 'claude', model: 'sonnet', text: '', steps: [], status: 'error',
    retryContext: { agent: 'claude', model: 'sonnet', prompt: 'dua', cwd: '/p' },
    error: { code: MISSING_SESSION_CODE, message: `No conversation found with session ID: ${STALE}` },
  });
  const record = createMessageNode(message, {
    onRetry: id => clicked.push(`retry:${id}`),
    onRecoverSession: id => clicked.push(`recover:${id}`),
  });
  root.append(record.el);
  const visible = requireAll(requireElement(record.el, '.msg-error-box'), 'button').filter(button => !button.hidden);
  expect(visible.map(button => button.textContent)).toEqual(['Mulai sesi baru dari ringkasan']);
  visible[0]!.dispatchEvent(new Event('click'));
  expect(clicked).toEqual(['recover:a']);
  expect(requireElement(record.el, '.msg-error-text').textContent).toContain('sudah tidak ada di CLI');
}));
