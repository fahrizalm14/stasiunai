import { expect, test } from 'bun:test';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createConversationService } from '../../src/core/conversations.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createTaskQueue } from '../../src/ui/task-queue.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { withStoreDir } from '../store/fixture.js';

const nodePlatform = createNodePlatform();
const FENCE = '`'.repeat(3);

/** A fake CLI whose turns finish when the test releases them. */
function controlledAgent() {
  const runs = [];
  async function* startTurn(_platform, agent, options) {
    const gate = Promise.withResolvers();
    const run = { agent, options, events: [], release: (events = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) yield { type: 'done', status: options.signal.aborted ? 'stopped' : 'success' };
  }
  return { runs, startTurn };
}

async function setup(dir, { quotaState } = {}) {
  const repo = await openStore(nodePlatform, { dir });
  const chats = createConversationService(nodePlatform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const agent = controlledAgent();
  let queue;
  const turns = createChatTurns({
    store, getPlatform: () => ({ kind: 'bridge' }), getChats: () => chats, startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask, getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => queue.onSettled(conv, message, info),
  });
  queue = createTaskQueue({ store, turns, getRepo: () => repo, getChats: () => chats, quotaState });
  const chat = (cwd) => {
    const conv = createConversation({ cwd, activeModel: 'sonnet', activePermission: 'edit' });
    store.state.conversations.push(conv);
    return conv;
  };
  return { repo, chats, store, turns, queue, agent, chat };
}

const until = async (check, label = 'condition') => {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};

test('two messages in one chat run in order while a chat in another folder runs alongside', () => withStoreDir(async dir => {
  const { queue, agent, chat, repo } = await setup(dir);
  const a = chat('/work/a');
  const b = chat('/work/b');
  const c = chat('/work/a');
  expect(await queue.submit(a, { prompt: 'satu' })).toBe(true);
  expect(await queue.submit(a, { prompt: 'dua' })).toBe(true);
  expect(await queue.submit(b, { prompt: 'lain' })).toBe(true);
  expect(await queue.submit(c, { prompt: 'folder sama' })).toBe(true);
  await until(() => agent.runs.length === 2, 'two runs');
  expect(agent.runs.map(run => run.options.prompt.split('\n').at(-1))).toEqual(['satu', 'lain']);
  expect(queue.holdReason(c)).toBe('folder');
  expect(queue.queued(a.id).map(item => item.prompt)).toEqual(['dua']);

  agent.runs[0].release([{ type: 'text', delta: 'ok satu' }]);
  await until(() => agent.runs.length === 3, 'second message of chat A');
  // The second message continues the session the first turn reported.
  expect(agent.runs[2].options.sessionId).toBe('session-1');
  expect(agent.runs[2].options.prompt).toBe('dua');
  agent.runs[1].release();
  agent.runs[2].release();
  await until(() => agent.runs.length === 4, 'chat C after folder frees');
  agent.runs[3].release();
  await until(() => !a.running && !b.running && !c.running && !queue.all().length, 'idle');
  const messages = (await repo.listMessages(a.id)).filter(row => row.role === 'user').map(row => row.text);
  expect(messages).toEqual(['satu', 'dua']);
  expect(await repo.listQueue({ statuses: ['done'] })).toHaveLength(4);
}));

test('a queued row starts once even when two windows race for it', () => withStoreDir(async dir => {
  const first = await setup(dir);
  const conv = first.chat('/work/a');
  await first.queue.submit(conv, { prompt: 'sekali' });
  await until(() => first.agent.runs.length === 1, 'first window run');
  const [row] = await first.repo.listQueue({ statuses: ['running'] });

  const second = await setup(dir);
  const mirror = createConversation({ id: conv.id, persisted: true, cwd: '/work/a', activeModel: 'sonnet' });
  second.store.state.conversations.push(mirror);
  const started = second.turns.send(row.prompt, row.prompt, [], mirror, { queueId: row.id, context: { agent: 'claude', permission: 'edit', cwd: '/work/a' } });
  expect(started).toBe(true);
  await until(() => !mirror.running, 'second window gives up');
  expect(second.agent.runs).toHaveLength(0);
  expect(mirror.messages).toHaveLength(0);
  first.agent.runs[0].release();
  await until(() => !conv.running, 'first finishes');
  expect((await first.repo.listMessages(conv.id)).filter(item => item.role === 'user')).toHaveLength(1);
}));

test('after a reload, running turns are interrupted and queued messages wait for Lanjutkan antrean', () => withStoreDir(async dir => {
  const before = await setup(dir);
  const conv = before.chat('/work/a');
  await before.queue.submit(conv, { prompt: 'berjalan' });
  await before.queue.submit(conv, { prompt: 'menunggu' });
  await until(() => before.agent.runs.length === 1, 'run');
  // The window closes here: the process and the in-memory queue disappear.

  const after = await setup(dir);
  const reopened = createConversation({ id: conv.id, persisted: true, loaded: true, cwd: '/work/a', activeModel: 'sonnet' });
  after.store.state.conversations.push(reopened);
  await after.queue.restore();
  expect(after.queue.isPaused(conv.id)).toBe(true);
  expect(after.queue.holdReason(reopened)).toBe('paused');
  expect(after.queue.interruptedFor(conv.id)).toHaveLength(1);
  reopened.messages = (await after.repo.listMessages(conv.id)).map(mapStoredMessage);
  await after.queue.decorate(reopened);
  const cut = reopened.messages.find(message => message.role === 'assistant');
  expect(cut.status).toBe('interrupted');
  expect(cut.retryContext.prompt).toBe('berjalan');
  expect(after.agent.runs).toHaveLength(0);

  after.queue.resume(conv.id);
  await until(() => after.agent.runs.length === 1, 'resumed');
  expect(after.agent.runs[0].options.prompt).toBe('menunggu');
  after.agent.runs[0].release();
  await until(() => !reopened.running, 'done');
  // Re-running the interrupted turn is a separate, explicit action.
  expect(await after.queue.retry(reopened, cut)).toBe(true);
  await until(() => after.agent.runs.length === 2, 'retry');
  expect(after.agent.runs[1].options.prompt).toBe('berjalan');
  after.agent.runs[1].release();
  await until(() => !reopened.running, 'retry done');
  expect(after.queue.interruptedFor(conv.id)).toHaveLength(0);
}));

test('a question holds its chat, another chat keeps running, and a double answer continues once', () => withStoreDir(async dir => {
  const { queue, agent, chat, repo } = await setup(dir);
  const a = chat('/work/a');
  const b = chat('/work/b');
  await queue.submit(a, { prompt: 'tanya aku' });
  await until(() => agent.runs.length === 1, 'run A');
  await queue.submit(a, { prompt: 'pesan berikutnya' });
  agent.runs[0].release([{ type: 'text', delta: `Perlu konfirmasi.\n${FENCE}stasiunai-question\nWarna apa?\n- Merah\n- Biru\n${FENCE}\n` }]);
  await until(() => !a.running, 'A asks');
  const asked = a.messages.at(-1);
  expect(asked.question).toMatchObject({ prompt: 'Warna apa?', options: ['Merah', 'Biru'], status: 'pending' });
  expect(queue.holdReason(a)).toBe('question');
  await queue.submit(b, { prompt: 'chat B' });
  await until(() => agent.runs.length === 2, 'B runs');
  const [x, y] = await Promise.all([queue.answer(a, asked, 'Biru'), queue.answer(a, asked, 'Merah')]);
  expect([x, y].filter(Boolean)).toHaveLength(1);
  await until(() => agent.runs.length === 3, 'follow-up');
  expect(agent.runs[2].options.prompt).toContain('Biru');
  expect(agent.runs[2].options.sessionId).toBe('session-1');
  agent.runs[2].release();
  await until(() => agent.runs.length === 4, 'ordinary message after the answer');
  expect(agent.runs[3].options.prompt).toBe('pesan berikutnya');
  agent.runs[1].release();
  agent.runs[3].release();
  await until(() => !a.running && !b.running, 'idle');
  const [stored] = await repo.listQuestions(a.id);
  expect(stored).toMatchObject({ status: 'answered', answer: 'Biru' });
  const done = await repo.listQueue({ conversationId: a.id, statuses: ['done'] });
  expect(done.sort((p, q) => p.startedAt - q.startedAt).map(item => item.kind)).toEqual(['message', 'answer', 'message']);
}));

test('a read-only refusal offers Edit di folder and retries once with the same prompt', () => withStoreDir(async dir => {
  const { queue, agent, chat, repo } = await setup(dir);
  const conv = chat('/work/a');
  conv.activePermission = 'read-only';
  await queue.submit(conv, { prompt: 'Simpan ringkasan', files: ['/work/a/lampiran.png'] });
  await until(() => agent.runs.length === 1, 'run');
  agent.runs[0].release([
    { type: 'text', delta: 'Saya tidak bisa menulis file.' },
    { type: 'denied', tool: 'Write', path: '/work/a/ringkasan.md', write: true },
  ]);
  await until(() => !conv.running, 'blocked');
  const message = conv.messages.at(-1);
  expect(message.status).toBe('done');
  expect(message.blocked).toMatchObject({ state: 'blocked', source: 'preset', actions: ['change-permission'], folder: '/work/a' });
  const [saved] = (await repo.listMessages(conv.id)).filter(row => row.role === 'assistant');
  expect(mapStoredMessage(saved).blocked).toMatchObject({ state: 'blocked', source: 'preset' });
  expect(mapStoredMessage(saved).retryContext).toMatchObject({ prompt: 'Simpan ringkasan', files: ['/work/a/lampiran.png'] });

  expect(await queue.retry(conv, message, { permission: 'edit' })).toBe(true);
  await until(() => agent.runs.length === 2, 'retry');
  expect(agent.runs[1].options).toMatchObject({ permission: 'edit', sessionId: 'session-1' });
  const [retryRow] = await repo.listQueue({ conversationId: conv.id, statuses: ['running'] });
  expect(retryRow).toMatchObject({ kind: 'retry', permission: 'edit', files: ['/work/a/lampiran.png'] });
  expect(agent.runs[1].options.prompt).toBe('Simpan ringkasan');
  expect(conv.activePermission).toBe('read-only');
  agent.runs[1].release([{ type: 'step', kind: 'file', title: 'Write', detail: '/work/a/ringkasan.md', state: 'done',
    info: { op: 'create', path: '/work/a/ringkasan.md' } }]);
  await until(() => !conv.running, 'retry done');
  expect(conv.messages.at(-1).blocked).toBeUndefined();
}));

test('quota holds queued work until the user retries or quota is confirmed', () => withStoreDir(async dir => {
  let state = 'blocked';
  const { queue, agent, chat } = await setup(dir, { quotaState: () => state });
  const conv = chat('/work/a');
  await queue.submit(conv, { prompt: 'tunggu kuota' });
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(0);
  expect(queue.holdReason(conv)).toBe('quota');
  state = 'available';
  await queue.pump();
  await until(() => agent.runs.length === 1, 'released');
  agent.runs[0].release();
  await until(() => !conv.running, 'done');
}));

test('Kirim sekarang stops the running turn and starts the chosen message next in the same session', () => withStoreDir(async dir => {
  const { queue, agent, chat, repo } = await setup(dir);
  const a = chat('/work/a');
  await queue.submit(a, { prompt: 'panjang' });
  await until(() => agent.runs.length === 1, 'first run');
  await queue.submit(a, { prompt: 'dua' });
  await queue.submit(a, { prompt: 'penting' });
  const urgent = queue.queued(a.id).find(item => item.prompt === 'penting');
  expect(await queue.sendNow(urgent.id)).toBe(true);
  expect(queue.queued(a.id).map(item => item.prompt)).toEqual(['penting', 'dua']);
  await until(() => agent.runs[0].options.signal.aborted, 'running turn stopped');
  agent.runs[0].release(); // a real CLI exits once aborted
  await until(() => agent.runs.length === 2, 'urgent run');
  expect(agent.runs[1].options.prompt).toBe('penting');
  expect(agent.runs[1].options.sessionId).toBe('session-1');
  agent.runs[1].release();
  await until(() => agent.runs.length === 3, 'remaining message');
  expect(agent.runs[2].options.prompt).toBe('dua');
  agent.runs[2].release();
  await until(() => !a.running && !queue.all().length, 'idle');
  const order = (await repo.listMessages(a.id)).filter(row => row.role === 'user').map(row => row.text);
  expect(order).toEqual(['panjang', 'penting', 'dua']);
}));

/** Fake turn that accepts added input like Claude Code with stream-json stdin. */
function inputAgent() {
  const runs = [];
  async function* startTurn(_platform, agent, options) {
    const run = { options, added: [], wake: null, finish: null };
    runs.push(run);
    const done = new Promise(resolve => { run.finish = resolve; });
    options.onInput?.((text, id) => {
      run.added.push({ text, id });
      run.wake?.();
      return true;
    });
    yield { type: 'session', sessionId: `session-${runs.length}` };
    while (true) {
      const next = await Promise.race([done.then(() => 'done'), new Promise(resolve => { run.wake = () => resolve('input'); })]);
      if (next === 'done') break;
      run.wake = null;
    }
    for (const { text, id } of run.read ?? []) yield { type: 'step', kind: 'input', title: 'Pesan tambahan', detail: text, state: 'done', info: { inputId: id } };
    options.onInput?.(null);
    yield { type: 'done', status: options.signal.aborted ? 'stopped' : 'success' };
  }
  return { runs, startTurn };
}

test('a message sent while Claude works joins the running turn; an unread one goes back to the queue', () => withStoreDir(async dir => {
  const repo = await openStore(nodePlatform, { dir });
  const chats = createConversationService(nodePlatform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const agent = inputAgent();
  let queue;
  const turns = createChatTurns({
    store, getPlatform: () => ({ kind: 'bridge' }), getChats: () => chats, startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask, getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => queue.onSettled(conv, message, info),
    onInputRead: (conv, id) => queue.onInputRead(conv, id),
  });
  queue = createTaskQueue({ store, turns, getRepo: () => repo, getChats: () => chats });
  const conv = createConversation({ cwd: '/work/a', activeModel: 'sonnet', activePermission: 'edit' });
  store.state.conversations.push(conv);

  await queue.submit(conv, { prompt: 'kerjakan' });
  await until(() => turns.canInput(conv, 'claude'), 'turn accepts input');
  await queue.submit(conv, { prompt: 'tambahan' });
  expect(agent.runs[0].added.map(entry => entry.text)).toEqual(['tambahan']);
  expect(queue.queued(conv.id)).toEqual([]);
  expect(queue.added(conv.id)).toHaveLength(1);
  agent.runs[0].read = agent.runs[0].added;
  agent.runs[0].finish();
  await until(() => !conv.running && !queue.all().length, 'turn done');
  expect(agent.runs).toHaveLength(1);
  const message = conv.messages.findLast(item => item.role === 'assistant');
  expect(message.status).toBe('done');
  expect(message.steps.filter(step => step.kind === 'input').map(step => step.detail)).toEqual(['tambahan']);
  expect(await repo.listQueue({ statuses: ['done'] })).toHaveLength(2);

  // Stopped before Claude read it: the message runs as the next turn.
  await queue.submit(conv, { prompt: 'kedua' });
  await until(() => turns.canInput(conv, 'claude'), 'second turn accepts input');
  await queue.submit(conv, { prompt: 'belum terbaca' });
  turns.stop(conv);
  agent.runs[1].finish();
  await until(() => agent.runs.length === 3, 'unread message runs next');
  expect(agent.runs[2].options.prompt).toBe('belum terbaca');
  agent.runs[2].finish();
  await until(() => !conv.running && !queue.all().length, 'idle');
}));
