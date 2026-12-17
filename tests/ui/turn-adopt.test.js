import { expect, test } from 'bun:test';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createTaskQueue } from '../../src/ui/task-queue.js';

function setup({ sessions = {}, attach } = {}) {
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
    store, getPlatform: () => platform, getChats: () => chats, scheduleFrame: queueMicrotask,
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
