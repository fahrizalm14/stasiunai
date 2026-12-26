import { expect, test } from 'bun:test';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createTaskQueue } from '../../src/ui/task-queue.js';

function setup({ sessions = {}, attach, onTurnSettled } = {}) {
  const store = createStore();
  const conv = store.getActiveConversation();
  conv.id = 'chat-1';
  conv.loaded = true;
  const message = { id: 'ast-1', role: 'assistant', agent: 'codex', text: 'sebagian', steps: [{ id: 's0', title: 'lama' }], status: 'streaming' };
  conv.messages = [{ id: 'usr-1', role: 'user', text: 'tanya' }, message];
  const calls = { resume: [], events: [], start: 0 };
  const chats = {
    resumeTurn: input => { calls.resume.push(input); return { ...input }; },
    recordEvent: (_turn, event) => { calls.events.push(event.type); },
  };
  const platform = { kind: 'bridge', sessions };
  const turns = createChatTurns({
    store, getPlatform: () => platform, getChats: () => chats, scheduleFrame: queueMicrotask, onTurnSettled,
    startTurn: () => { calls.start += 1; throw new Error('must not spawn'); },
    attachTurn: attach ?? (async function* () {
      yield { type: 'text', delta: 'jawaban ' };
      yield { type: 'text', delta: 'akhir' };
      yield { type: 'done', status: 'success' };
    }),
  });
  const idle = () => new Promise(resolve => {
    const check = () => conv.running ? setTimeout(check, 5) : resolve();
    check();
  });
  return { turns, conv, message, calls, idle };
}
const item = { id: 'q1', assistantMessageId: 'ast-1', prompt: 'tanya', context: { agent: 'codex', cwd: '/tmp', permission: 'edit' } };

test('adopt rebuilds the stored assistant message from the host replay without spawning', async () => {
  const { turns, conv, message, calls, idle } = setup();
  expect(turns.adopt(conv, item)).toBe(true);
  expect(conv.running).toBe(true);
  await idle();
  expect(conv.messages.map(entry => entry.id)).toEqual(['usr-1', 'ast-1']);
  expect(message).toMatchObject({ text: 'jawaban akhir', status: 'done' });
  expect(message.steps).toEqual([]);
  expect(calls.start).toBe(0);
  expect(calls.resume).toHaveLength(1);
  expect(calls.resume[0]).toMatchObject({ assistantMessageId: 'ast-1', conversationId: 'chat-1', queueId: 'q1' });
  expect(calls.events).toEqual(['text', 'text', 'done']);
});

test('adopt refuses when the host keeps no sessions, the message is missing, or the chat is busy', async () => {
  const none = setup();
  const noSessions = createChatTurns({
    store: createStore(), getPlatform: () => ({ kind: 'bridge' }), getChats: () => null, scheduleFrame: queueMicrotask,
  });
  expect(noSessions.adopt(none.conv, item)).toBe(false);
  expect(none.turns.adopt(none.conv, { ...item, assistantMessageId: 'ghost' })).toBe(false);
  expect(none.turns.adopt(none.conv, item)).toBe(true);
  expect(none.turns.adopt(none.conv, item)).toBe(false);
  await none.idle();
});

test('a replay that reports a missing host turn ends as an error, never a second process', async () => {
  const { turns, conv, message, calls, idle } = setup({
    attach: async function* () {
      yield { type: 'error', code: 'ESRCH', message: 'hilang' };
      yield { type: 'done', status: 'error' };
    },
  });
  turns.adopt(conv, item);
  await idle();
  expect(message.status).toBe('error');
  expect(message.error.code).toBe('ESRCH');
  expect(calls.start).toBe(0);
});

function queueFixture({ live, adoptResult }) {
  const store = createStore();
  const conv = store.getActiveConversation();
  conv.id = 'chat-1';
  const calls = { recover: [], adopted: [], released: [] };
  const row = id => ({
    id, conversationId: 'chat-1', kind: 'message', priority: 0, prompt: 'tanya', titleText: 'tanya', files: [],
    agent: 'codex', model: null, effort: null, permission: 'edit', cwd: '/tmp', remote: false,
    status: 'running', assistantMessageId: `ast-${id}`, createdAt: 1,
  });
  let recovered = false;
  const repo = {
    recoverQueue: async options => { calls.recover.push(options.keep); recovered = true; return []; },
    listQueue: async ({ statuses }) => statuses.includes('running')
      ? [row('q1'), row('q2')]
      : [{ ...row('q2'), status: 'interrupted' }].filter(() => recovered),
    listPendingQuestionChats: async () => [],
  };
  const queue = createTaskQueue({
    store, getRepo: () => repo, getChats: () => null,
    turns: { adopt: (_conv, entry) => { calls.adopted.push(entry.id); return adoptResult(entry.id); } },
    liveTurns: async () => live, releaseTurn: async id => { calls.released.push(id); },
  });
  return { queue, calls, conv };
}

test('restore keeps live turns and adopts them; a turn that cannot be adopted is released and interrupted', async () => {
  const { queue, calls, conv } = queueFixture({ live: ['q1', 'q2'], adoptResult: id => id === 'q1' });
  await queue.restore();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(calls.recover[0]).toEqual(['q1', 'q2']);
  expect(calls.adopted).toEqual(['q1', 'q2']);
  expect(calls.released).toEqual(['q2']);
  // Only the adopted turn stays kept when the failed one is interrupted.
  expect(calls.recover.at(-1)).toEqual(['q1']);
  expect(queue.interruptedFor(conv.id).map(item => item.id)).toEqual(['q2']);
});

test('restore without live host sessions interrupts running rows as before', async () => {
  const { queue, calls } = queueFixture({ live: [], adoptResult: () => true });
  await queue.restore();
  expect(calls.recover).toEqual([[]]);
  expect(calls.adopted).toEqual([]);
});

test('adopt hands the chat session ID and previous Claude plan to the replay', async () => {
  const seen = [];
  const { turns, conv, message, idle } = setup({
    attach: async function* (_platform, agent, opts) {
      seen.push({ agent, sessionId: opts.sessionId, planTasks: opts.planTasks });
      yield { type: 'done', status: 'success' };
    },
  });
  const todos = [{ taskId: '1', text: 'Satu', status: 'pending' }];
  message.agent = 'claude';
  conv.sessions = { claude: 's-1' };
  conv.messages.unshift({ id: 'old', role: 'assistant', steps: [{ id: 'p', info: { op: 'todo', planSessionId: 's-1', todos } }] });
  expect(turns.adopt(conv, { ...item, context: { ...item.context, agent: 'claude' } })).toBe(true);
  await idle();
  expect(seen).toEqual([{ agent: 'claude', sessionId: 's-1', planTasks: todos }]);
});

test('an adopted turn reports its end once, and a second adopt of the same chat starts nothing', async () => {
  const settled = [];
  const { turns, conv, calls, idle } = setup({ onTurnSettled: (_conv, agent, message, info) => settled.push([agent, message?.status, info.queueId]) });
  expect(turns.adopt(conv, item)).toBe(true);
  // A second tab or a repeated restore for the same chat cannot add a second follower.
  expect(turns.adopt(conv, item)).toBe(false);
  await idle();
  expect(settled).toEqual([['codex', 'done', 'q1']]);
  expect(calls.resume).toHaveLength(1);
});

test('Stop after adoption aborts the replay stream and ends the message as stopped', async () => {
  let signal;
  const { turns, conv, message, idle } = setup({
    attach: async function* (_platform, _agent, opts) {
      signal = opts.signal;
      yield { type: 'text', delta: 'sebagian' };
      await new Promise(resolve => opts.signal.addEventListener('abort', resolve, { once: true }));
      yield { type: 'done', status: 'stopped' };
    },
  });
  turns.adopt(conv, item);
  await new Promise(resolve => setTimeout(resolve, 10));
  turns.stop(conv);
  await idle();
  expect(signal.aborted).toBe(true);
  expect(message.status).toBe('stopped');
});
