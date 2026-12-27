import { expect, test } from 'bun:test';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { createConversationService } from '../../src/core/conversations.js';
import { openStore } from '../../src/core/store/repo.js';
import type { AgentEvent, AgentId, StepInfo } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createConversation, createStore, type Conversation } from '../../src/ui/state.js';
import { mapStoredConversation, mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createTaskQueue, type TaskQueueDeps } from '../../src/ui/task-queue.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createWorktrees } from '../../src/ui/worktrees.js';
import { withStoreDir } from '../store/fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { partial } from './partial-fixtures.js';

type StoreRepo = NonNullable<Awaited<ReturnType<typeof openStore>>>;

interface ControlledRun {
  agent: AgentId;
  options: AgentOptions;
  events: AgentEvent[];
  release: (events?: AgentEvent[]) => void;
}

interface InputRun {
  options: AgentOptions;
  added: { text: string; id: string }[];
  read?: { text: string; id: string }[];
  wake: (() => void) | null;
  finish: (() => void) | null;
}

const nodePlatform = createNodePlatform();
const FENCE = '`'.repeat(3);

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

/** A fake CLI whose turns finish when the test releases them. */
function controlledAgent() {
  const runs: ControlledRun[] = [];
  async function* startTurn(_platform: Platform, agent: AgentId, options: AgentOptions): AsyncGenerator<AgentEvent> {
    const gate = Promise.withResolvers<AgentEvent[]>();
    const run: ControlledRun = { agent, options, events: [], release: (events = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) yield { type: 'done', status: options.signal?.aborted ? 'stopped' : 'success' };
  }
  return { runs, startTurn };
}

async function setup(dir: string, { quotaState }: { quotaState?: TaskQueueDeps['quotaState'] } = {}) {
  const repo = await openStore(nodePlatform, { dir });
  const chats = createConversationService(nodePlatform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const agent = controlledAgent();
  let queue: ReturnType<typeof createTaskQueue>;
  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    getChats: () => chats,
    startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask,
    getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => queue.onSettled(conv, message, info),
  });
  queue = createTaskQueue({ store, turns, getRepo: () => repo, getChats: () => chats, quotaState });
  const chat = (cwd: string) => {
    const conv = createConversation({ cwd, activeModel: 'sonnet', activePermission: 'edit' });
    store.state.conversations.push(conv);
    return conv;
  };
  return { repo, chats, store, turns, queue, agent, chat };
}

type TestEnv = Awaited<ReturnType<typeof setup>>;

const until = async (check: () => boolean, label = 'condition') => {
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
  expect(queue.hasConversation(a.id)).toBe(true);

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

test('a running chat keeps the folder it started in when its folder changes (issue #17)', () => withStoreDir(async dir => {
  const { queue, agent, chat } = await setup(dir);
  const a = chat('/work/a');
  const b = chat('/work/a');
  const c = chat('/work/b');
  await queue.submit(a, { prompt: 'A' });
  await until(() => agent.runs.length === 1, 'A runs in /work/a');
  a.cwd = '/work/b';
  await queue.submit(b, { prompt: 'B' });
  await queue.submit(c, { prompt: 'C' });
  expect(queue.holdReason(b)).toBe('folder');
  await until(() => agent.runs.length === 2, 'C runs beside A');
  expect(agent.runs.map(run => run.options.prompt.split('\n').at(-1))).toEqual(['A', 'C']);

  agent.runs[0].release();
  agent.runs[1].release();
  await until(() => agent.runs.length === 3, 'B starts once A frees /work/a');
  expect(agent.runs[2].options.prompt.split('\n').at(-1)).toBe('B');
  agent.runs[2].release();
  await until(() => !a.running && !b.running && !c.running && !queue.all().length, 'idle');
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(3);
}));

test('a trailing slash and a direct send cannot start a second turn in a busy folder (issue #17)', () => withStoreDir(async dir => {
  const { queue, turns, agent, chat } = await setup(dir);
  const a = chat('/work/a');
  const b = chat('/work/a/');
  await queue.submit(a, { prompt: 'satu' });
  await until(() => agent.runs.length === 1, 'A runs');
  await queue.submit(b, { prompt: 'dua' });
  expect(queue.holdReason(b)).toBe('folder');
  expect(turns.send('langsung', 'langsung', [], b)).toBe(false);
  expect(b.running).toBe(false);
  expect(agent.runs).toHaveLength(1);

  agent.runs[0].release();
  await until(() => agent.runs.length === 2, 'B starts once A settles');
  expect(agent.runs[1].options.prompt.split('\n').at(-1)).toBe('dua');
  agent.runs[1].release();
  await until(() => !a.running && !b.running && !queue.all().length, 'idle');
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(2);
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
  const cut = requireValue(reopened.messages.find(message => message.role === 'assistant'), 'interrupted message');
  expect(cut.status).toBe('interrupted');
  expect(cut.retryContext?.prompt).toBe('berjalan');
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

test('a new prompt clears the interrupted alert of its chat without a retry', () => withStoreDir(async dir => {
  const before = await setup(dir);
  const conv = before.chat('/work/a');
  await before.queue.submit(conv, { prompt: 'berjalan' });
  await until(() => before.agent.runs.length === 1, 'run');

  const after = await setup(dir);
  const reopened = createConversation({ id: conv.id, persisted: true, loaded: true, cwd: '/work/a', activeModel: 'sonnet' });
  after.store.state.conversations.push(reopened);
  await after.queue.restore();
  expect(after.queue.interruptedFor(conv.id)).toHaveLength(1);

  await after.queue.submit(reopened, { prompt: 'pesan baru' });
  expect(after.queue.interruptedFor(conv.id)).toHaveLength(0);
  await until(() => after.agent.runs.length === 1, 'new prompt runs');
  after.agent.runs[0].release();
  await until(() => !reopened.running, 'done');

  const again = await setup(dir);
  const reloaded = createConversation({ id: conv.id, persisted: true, loaded: true, cwd: '/work/a', activeModel: 'sonnet' });
  again.store.state.conversations.push(reloaded);
  await again.queue.restore();
  expect(again.queue.interruptedFor(conv.id)).toHaveLength(0);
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
  const asked = requireValue(a.messages.at(-1), 'asked message');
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
  expect(done.sort((p, q) => (p.startedAt ?? 0) - (q.startedAt ?? 0)).map(item => item.kind)).toEqual(['message', 'answer', 'message']);
}));

test('a read-only refusal offers Edit di folder and continues once', () => withStoreDir(async dir => {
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
  const message = requireValue(conv.messages.at(-1), 'blocked message');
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
  expect(agent.runs[1].options.prompt).toContain('menyetujui pelaksanaan rencana');
  expect(agent.runs[1].options.prompt).toContain('Write /work/a/ringkasan.md');
  expect(agent.runs[1].options.prompt).not.toContain('Simpan ringkasan');
  expect(conv.activePermission).toBe('read-only');
  agent.runs[1].release([{ type: 'step', kind: 'file', title: 'Write', detail: '/work/a/ringkasan.md', state: 'done',
    info: { op: 'create', path: '/work/a/ringkasan.md' } }]);
  await until(() => !conv.running, 'retry done');
  expect(conv.messages.at(-1)?.blocked).toBeUndefined();
}));

test('quota holds queued work until the user retries or quota is confirmed', () => withStoreDir(async dir => {
  let state: ReturnType<NonNullable<TaskQueueDeps['quotaState']>> = 'blocked';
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
  const urgent = requireValue(queue.queued(a.id).find(item => item.prompt === 'penting'), 'urgent item');
  expect(await queue.sendNow(urgent.id)).toBe(true);
  expect(queue.queued(a.id).map(item => item.prompt)).toEqual(['penting', 'dua']);
  await until(() => Boolean(agent.runs[0].options.signal?.aborted), 'running turn stopped');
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
  const runs: InputRun[] = [];
  async function* startTurn(_platform: Platform, _agent: AgentId, options: AgentOptions): AsyncGenerator<AgentEvent> {
    const run: InputRun = { options, added: [], wake: null, finish: null };
    runs.push(run);
    const done = new Promise<void>(resolve => { run.finish = resolve; });
    options.onInput?.((text, id) => {
      run.added.push({ text, id });
      run.wake?.();
      return true;
    });
    yield { type: 'session', sessionId: `session-${runs.length}` };
    while (true) {
      const next = await Promise.race([done.then(() => 'done'), new Promise<string>(resolve => { run.wake = () => resolve('input'); })]);
      if (next === 'done') break;
      run.wake = null;
    }
    for (const { text, id } of run.read ?? []) yield { type: 'step', kind: 'input', title: 'Pesan tambahan', detail: text, state: 'done', info: partial<StepInfo>({ inputId: id }) };
    options.onInput?.(null);
    yield { type: 'done', status: options.signal?.aborted ? 'stopped' : 'success' };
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
  let queue: ReturnType<typeof createTaskQueue>;
  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    getChats: () => chats,
    startTurn: agent.startTurn,
    scheduleFrame: queueMicrotask,
    getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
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
  expect(queue.hasConversation(conv.id)).toBe(true);
  agent.runs[0].read = agent.runs[0].added;
  agent.runs[0].finish?.();
  await until(() => !conv.running && !queue.all().length, 'turn done');
  expect(agent.runs).toHaveLength(1);
  const message = requireValue(conv.messages.findLast(item => item.role === 'assistant'), 'assistant message');
  expect(message.status).toBe('done');
  expect((message.steps ?? []).filter(step => step.kind === 'input').map(step => step.detail)).toEqual(['tambahan']);
  expect(await repo.listQueue({ statuses: ['done'] })).toHaveLength(2);

  // Stopped before Claude read it: the message runs as the next turn.
  await queue.submit(conv, { prompt: 'kedua' });
  await until(() => turns.canInput(conv, 'claude'), 'second turn accepts input');
  await queue.submit(conv, { prompt: 'belum terbaca' });
  turns.stop(conv);
  agent.runs[1].finish?.();
  await until(() => agent.runs.length === 3, 'unread message runs next');
  expect(agent.runs[2].options.prompt).toBe('belum terbaca');
  agent.runs[2].finish?.();
  await until(() => !conv.running && !queue.all().length, 'idle');
}));

/** Worktree service wired to the test queue and a platform where only the origin exists. */
function worktreeFixture(env: TestEnv, platform: Platform, changes: string[] = []) {
  const worktrees = createWorktrees({
    store: env.store, getPlatform: () => platform, getRepo: () => env.repo, getChats: () => env.chats,
    hasQueuedWork: conv => env.queue.queued(conv.id).length > 0, queue: env.queue,
    onWorkdirChange: conv => { changes.push(conv.cwd); void env.queue.pump(); },
  });
  return { worktrees, changes };
}

async function storedWorktreeChat(env: TestEnv, _id: string, { cwd, base, repo }: { cwd: string; base: string; repo: string }): Promise<Conversation> {
  const conv = env.chat(cwd);
  await env.repo.createConversation({ id: conv.id, title: 'Worktree hilang' });
  conv.persisted = true;
  conv.worktree = { path: cwd, base, repo };
  conv.cwd = cwd;
  await env.repo.updateConversation(conv.id, { worktreePath: cwd, worktreeBase: base, worktreeRepo: repo });
  return conv;
}

test('queued messages on a missing worktree stay held and move to the origin only after an explicit choice', () => withStoreDir(async dir => {
  const project = '/project';
  const oldWorktree = '/old/worktree';
  const base = 'a'.repeat(40);
  const platform = makePartialPlatform({
    kind: 'bridge',
    fs: { ...makePartialPlatform().fs, exists: async path => path !== oldWorktree },
  });

  const first = await setup(dir);
  const conv = await storedWorktreeChat(first, 'chat-missing', { cwd: oldWorktree, base, repo: project });
  const firstWt = worktreeFixture(first, platform);
  expect(await firstWt.worktrees.check(conv)).toBe(false);
  expect(conv.worktreeMissing).toBe(true);
  expect(await first.queue.submit(conv, { prompt: 'satu' })).toBe(true);
  expect(await first.queue.submit(conv, { prompt: 'dua', files: ['/tmp/lampiran.png'] })).toBe(true);
  await Bun.sleep(20);
  expect(first.agent.runs).toHaveLength(0);
  expect(conv.worktreeMissing).toBe(true);
  expect((await first.repo.listQueue({ conversationId: conv.id })).map(row => [row.prompt, row.cwd]))
    .toEqual([['satu', oldWorktree], ['dua', oldWorktree]]);

  // Reopen the app: missing worktree is marked before restore, and the queued messages wait for Lanjutkan antrean.
  const second = await setup(dir);
  const reopened = mapStoredConversation(requireValue(await second.repo.getConversation(conv.id), 'stored conversation'));
  reopened.loaded = true;
  second.store.state.conversations.push(reopened);
  const secondWt = worktreeFixture(second, platform);
  expect(await secondWt.worktrees.check(reopened)).toBe(false);
  await second.queue.restore();
  expect(reopened.worktreeMissing).toBe(true);
  expect(second.queue.isPaused(reopened.id)).toBe(true);
  expect(second.queue.queued(reopened.id).map(item => item.prompt)).toEqual(['satu', 'dua']);

  // No explicit decision: the chat and queued tasks stay held on the missing worktree.
  await expect(secondWt.worktrees.recover(reopened, 'project')).rejects.toThrow('Pilih pindahkan atau batalkan');
  await Bun.sleep(20);
  expect(second.agent.runs).toHaveLength(0);
  expect(reopened.cwd).toBe(oldWorktree);
  expect(reopened.worktreeMissing).toBe(true);
  expect(secondWt.changes).toEqual([]);
  expect(second.queue.queuedAt(reopened.id, oldWorktree)).toHaveLength(2);

  // Explicit move updates SQLite and memory before detaching. Paused messages still do not spawn yet.
  await secondWt.worktrees.recover(reopened, 'project', { queued: 'move' });
  expect(reopened.worktree).toBeNull();
  expect(reopened.cwd).toBe(project);
  expect(reopened.worktreeMissing).toBe(false);
  expect(secondWt.changes).toEqual([project]);
  expect(second.queue.queuedAt(reopened.id, oldWorktree)).toEqual([]);
  expect(second.queue.queued(reopened.id).map(item => [item.prompt, item.context.cwd, item.files])).toEqual([
    ['satu', project, []], ['dua', project, ['/tmp/lampiran.png']],
  ]);
  await Bun.sleep(20);
  expect(second.agent.runs).toHaveLength(0);

  // Reload again: the decision persisted. Continue the queue and both prompts run in the origin in order.
  const third = await setup(dir);
  const stored = requireValue(await third.repo.getConversation(conv.id), 'stored conversation');
  expect(stored).toMatchObject({ worktreePath: null, folderPath: project });
  const finalConv = mapStoredConversation(stored);
  finalConv.loaded = true;
  third.store.state.conversations.push(finalConv);
  expect(finalConv.cwd).toBe(project);
  await third.queue.restore();
  expect(third.queue.isPaused(conv.id)).toBe(true);
  expect(third.agent.runs).toHaveLength(0);
  expect(third.queue.queued(conv.id).map(item => [item.prompt, item.context.cwd, item.files])).toEqual([
    ['satu', project, []], ['dua', project, ['/tmp/lampiran.png']],
  ]);
  third.queue.resume(conv.id);
  await until(() => third.agent.runs.length === 1, 'first prompt in origin');
  expect(third.agent.runs[0].options).toMatchObject({ prompt: 'satu', cwd: project });
  third.agent.runs[0].release([{ type: 'text', delta: 'ok satu' }]);
  await until(() => third.agent.runs.length === 2, 'second prompt in origin');
  expect(third.agent.runs[1].options).toMatchObject({ prompt: 'dua', cwd: project });
  third.agent.runs[1].release([{ type: 'text', delta: 'ok dua' }]);
  await until(() => !finalConv.running && !third.queue.all().length, 'queue done');
  expect(finalConv.messages.filter(message => message.role === 'user').map(message => message.text))
    .toEqual(['satu', 'dua']);
  const done = await third.repo.listQueue({ conversationId: conv.id, statuses: ['done'] });
  expect(done.map(row => [row.prompt, row.cwd])).toEqual([['satu', project], ['dua', project]]);
}));

test('cancelling queued work on a missing worktree leaves tasks in other folders alone', () => withStoreDir(async dir => {
  const project = '/project';
  const oldWorktree = '/old/worktree';
  const base = 'b'.repeat(40);
  const otherFolder = '/other/folder';
  const platform = makePartialPlatform({
    kind: 'bridge',
    fs: { ...makePartialPlatform().fs, exists: async path => path !== oldWorktree },
  });
  const env = await setup(dir);
  const conv = await storedWorktreeChat(env, 'chat-cancel', { cwd: oldWorktree, base, repo: project });
  const { worktrees, changes } = worktreeFixture(env, platform);
  await worktrees.check(conv);
  await env.queue.submit(conv, { prompt: 'batal' });
  await env.queue.submit(conv, {
    prompt: 'folder lain', context: { agent: 'claude', model: 'sonnet', permission: 'edit', cwd: otherFolder },
  });
  await Bun.sleep(20);
  expect(env.agent.runs).toHaveLength(0);

  await worktrees.recover(conv, 'project', { queued: 'cancel' });
  expect(conv.worktree).toBeNull();
  expect(conv.worktreeMissing).toBe(false);
  expect(conv.cwd).toBe(project);
  expect(changes).toEqual([project]);
  await until(() => env.agent.runs.length === 1, 'other folder task starts');
  expect(env.agent.runs[0].options).toMatchObject({ prompt: 'folder lain', cwd: otherFolder });
  expect(env.queue.queuedAt(conv.id, oldWorktree)).toEqual([]);
  const rows = await env.repo.listQueue({ conversationId: conv.id, statuses: ['queued', 'running', 'cancelled'] });
  expect(rows.map(row => [row.prompt, row.status, row.cwd])).toEqual([
    ['batal', 'cancelled', oldWorktree],
    ['folder lain', 'running', otherFolder],
  ]);
  env.agent.runs[0].release([{ type: 'text', delta: 'ok' }]);
  await until(() => !conv.running && !env.queue.all().length, 'done');
  expect(env.agent.runs.some(run => run.options.cwd === oldWorktree)).toBe(false);
  expect((await env.repo.listQueue({ conversationId: conv.id, statuses: ['done'] })).map(row => row.prompt))
    .toEqual(['folder lain']);
}));

test('a failed SQLite retarget keeps queued work held on the missing worktree across reload', () => withStoreDir(async dir => {
  const project = '/project';
  const oldWorktree = '/old/worktree';
  const base = 'c'.repeat(40);
  const platform = makePartialPlatform({
    kind: 'bridge',
    fs: { ...makePartialPlatform().fs, exists: async path => path !== oldWorktree },
  });
  const env = await setup(dir);
  const conv = await storedWorktreeChat(env, 'chat-fail', { cwd: oldWorktree, base, repo: project });
  const { worktrees, changes } = worktreeFixture(env, platform);
  await worktrees.check(conv);
  await env.queue.submit(conv, { prompt: 'tetap tertahan' });
  await Bun.sleep(20);
  expect(env.agent.runs).toHaveLength(0);

  env.repo.retargetQueued = async () => { throw new Error('SQLite penuh'); };
  await expect(worktrees.recover(conv, 'project', { queued: 'move' })).rejects.toThrow('SQLite penuh');
  expect(conv.worktree).not.toBeNull();
  expect(conv.worktreeMissing).toBe(true);
  expect(conv.cwd).toBe(oldWorktree);
  expect(changes).toEqual([]);
  expect(env.queue.queuedAt(conv.id, oldWorktree)).toHaveLength(1);
  expect(env.queue.queued(conv.id)[0].context.cwd).toBe(oldWorktree);
  await Bun.sleep(20);
  expect(env.agent.runs).toHaveLength(0);
  expect(await env.repo.listQueue({ conversationId: conv.id })).toMatchObject([
    { prompt: 'tetap tertahan', status: 'queued', cwd: oldWorktree },
  ]);

  const after = await setup(dir);
  const reopened = mapStoredConversation(requireValue(await after.repo.getConversation(conv.id), 'stored conversation'));
  reopened.loaded = true;
  after.store.state.conversations.push(reopened);
  const afterWt = worktreeFixture(after, platform);
  await afterWt.worktrees.check(reopened);
  await after.queue.restore();
  expect(reopened.worktreeMissing).toBe(true);
  expect(after.queue.isPaused(conv.id)).toBe(true);
  expect(after.queue.queuedAt(conv.id, oldWorktree)).toHaveLength(1);
  // Continuing after reload still cannot run because the worktree is missing.
  after.queue.resume(conv.id);
  await Bun.sleep(20);
  expect(after.queue.holdReason(reopened)).toBe('worktree');
  expect(after.agent.runs).toHaveLength(0);
}));

test('recreating a missing worktree keeps the queued cwd and runs once the folder exists', () => withStoreDir(async dir => {
  const project = '/repo';
  const oldWorktree = '/home/.stasiunai/worktrees/repo-chat';
  const base = 'd'.repeat(40);
  let folderExists = false;
  const defaults = makePartialPlatform();
  const platform = makePartialPlatform({
    kind: 'bridge',
    fs: {
      ...defaults.fs,
      home: async () => '/home',
      exists: async path => (path === oldWorktree ? folderExists : path === project),
    },
    proc: {
      ...defaults.proc,
      run: async (_cmd, args) => {
        if (args.includes('worktree') && args.includes('add')) folderExists = true;
        return { code: 0, stdout: '', stderr: '', signal: null, truncated: false };
      },
    },
  });
  const env = await setup(dir);
  const conv = await storedWorktreeChat(env, 'chat-recreate', { cwd: oldWorktree, base, repo: project });
  const { worktrees, changes } = worktreeFixture(env, platform);
  expect(await worktrees.check(conv)).toBe(false);
  await env.queue.submit(conv, { prompt: 'setelah dibuat ulang' });
  await Bun.sleep(20);
  expect(env.agent.runs).toHaveLength(0);

  await worktrees.recover(conv, 'recreate');
  expect(folderExists).toBe(true);
  expect(conv.worktreeMissing).toBe(false);
  expect(conv.cwd).toBe(oldWorktree);
  expect(conv.worktree).toMatchObject({ path: oldWorktree, base, repo: project });
  expect(changes).toEqual([oldWorktree]);
  await until(() => env.agent.runs.length === 1, 'queued task runs in restored worktree');
  expect(env.agent.runs[0].options).toMatchObject({ prompt: 'setelah dibuat ulang', cwd: oldWorktree });
  const [storedRow] = await env.repo.listQueue({ conversationId: conv.id });
  expect(storedRow).toMatchObject({ cwd: oldWorktree, status: 'running' });
  env.agent.runs[0].release([{ type: 'text', delta: 'ok' }]);
  await until(() => !conv.running && !env.queue.all().length, 'done');
}));

test('the moved context is written to SQLite before the scheduler starts the task', () => withStoreDir(async dir => {
  const project = '/project';
  const oldWorktree = '/old/worktree';
  const base = 'e'.repeat(40);
  const platform = makePartialPlatform({
    kind: 'bridge',
    fs: { ...makePartialPlatform().fs, exists: async path => path !== oldWorktree },
  });
  const env = await setup(dir);
  const conv = await storedWorktreeChat(env, 'chat-order', { cwd: oldWorktree, base, repo: project });
  const { worktrees } = worktreeFixture(env, platform);
  await worktrees.check(conv);
  await env.queue.submit(conv, { prompt: 'pindah', files: ['/tmp/a.png'] });
  await Bun.sleep(20);
  expect(env.agent.runs).toHaveLength(0);

  let retargetDone = false;
  const realRetarget = env.repo.retargetQueued.bind(env.repo);
  env.repo.retargetQueued = async input => {
    await Bun.sleep(30);
    const rows = await realRetarget(input);
    retargetDone = true;
    return rows;
  };
  const recovery = worktrees.recover(conv, 'project', { queued: 'move' });
  await Bun.sleep(10);
  expect(retargetDone).toBe(false);
  expect(conv.worktreeMissing).toBe(true);
  expect(env.agent.runs).toHaveLength(0);
  await recovery;
  await until(() => env.agent.runs.length === 1, 'moved task starts');
  expect(retargetDone).toBe(true);
  expect(env.agent.runs[0].options).toMatchObject({ prompt: 'pindah', cwd: project });
  const [runningRow] = await env.repo.listQueue({ conversationId: conv.id, statuses: ['running'] });
  expect(runningRow).toMatchObject({ prompt: 'pindah', cwd: project, files: ['/tmp/a.png'] });
  env.agent.runs[0].release([{ type: 'text', delta: 'ok' }]);
  await until(() => !conv.running && !env.queue.all().length, 'done');
}));

/** Make the next `count` calls of one SQLite method fail, then let them through. */
function failWrites<K extends 'saveQuestion' | 'dismissQuestion'>(repo: StoreRepo, method: K, count: number): void {
  const original = repo[method] as (...args: unknown[]) => Promise<unknown>;
  let left = count;
  repo[method] = (async (...args: unknown[]) => {
    if (left > 0) { left -= 1; throw new Error('SQLite tidak bisa menulis'); }
    return original(...args);
  }) as StoreRepo[K];
}

const QUESTION_TEXT = `Perlu konfirmasi.\n${FENCE}stasiunai-question\nWarna apa?\n- Merah\n- Biru\n${FENCE}\n`;

/** Send one message whose turn ends with the question block; returns the asked message. */
async function askAndFinish(queue: TestEnv['queue'], agent: TestEnv['agent'], conv: Conversation, prompt: string) {
  const before = agent.runs.length;
  await queue.submit(conv, { prompt });
  await until(() => agent.runs.length === before + 1, 'asking run');
  agent.runs.at(-1)?.release([{ type: 'text', delta: QUESTION_TEXT }]);
  await until(() => !conv.running, 'asked');
  return requireValue(conv.messages.at(-1), 'asked message');
}

test('cancelling a quota-held head starts the next message of another agent once (issue #27)', () => withStoreDir(async dir => {
  const { queue, agent, chat } = await setup(dir, { quotaState: name => (name === 'claude' ? 'blocked' : 'available') });
  const conv = chat('/work/a');
  await queue.submit(conv, { prompt: 'prompt claude', context: { agent: 'claude', permission: 'edit', cwd: '/work/a' } });
  await queue.submit(conv, { prompt: 'prompt codex', context: { agent: 'codex', permission: 'edit', cwd: '/work/a' } });
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(0);
  expect(queue.holdReason(conv)).toBe('quota');
  const [head] = queue.queued(conv.id);
  expect(head.prompt).toBe('prompt claude');
  expect(await queue.cancel(head.id)).toBe(true);
  await until(() => agent.runs.length === 1, 'codex starts after cancel');
  expect(agent.runs[0].agent).toBe('codex');
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(1);
  agent.runs[0].release();
  await until(() => !conv.running && !queue.all().length, 'done');
}));

test('cancelling a blocked head keeps the next message held while its folder is busy (issue #27)', () => withStoreDir(async dir => {
  const { queue, agent, chat } = await setup(dir, { quotaState: name => (name === 'claude' ? 'blocked' : 'available') });
  const other = chat('/work/a');
  const conv = chat('/work/a');
  await queue.submit(other, { prompt: 'chat lain', context: { agent: 'codex', permission: 'edit', cwd: '/work/a' } });
  await until(() => agent.runs.length === 1, 'other chat runs');
  await queue.submit(conv, { prompt: 'prompt claude', context: { agent: 'claude', permission: 'edit', cwd: '/work/a' } });
  await queue.submit(conv, { prompt: 'prompt codex', context: { agent: 'codex', permission: 'edit', cwd: '/work/a' } });
  const [head] = queue.queued(conv.id);
  expect(await queue.cancel(head.id)).toBe(true);
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(1);
  expect(queue.holdReason(conv)).toBe('folder');
  agent.runs[0].release();
  await until(() => agent.runs.length === 2, 'codex starts when the folder frees');
  expect(agent.runs[1].agent).toBe('codex');
  agent.runs[1].release();
  await until(() => !conv.running && !other.running, 'idle');
}));

test('a question whose save fails stays pending and answers once after the write recovers (issue #19)', () => withStoreDir(async dir => {
  const { queue, agent, chat, repo } = await setup(dir);
  const conv = chat('/work/a');
  // One failure for the save when the turn ends, one for the first answer attempt.
  failWrites(repo, 'saveQuestion', 2);
  const asked = await askAndFinish(queue, agent, conv, 'tanya aku');
  expect(asked.question).toMatchObject({ status: 'pending' });
  // A follow-up message must wait behind the pending question, so the hold has a head to report.
  await queue.submit(conv, { prompt: 'pesan tertahan' });
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(1);
  expect(queue.holdReason(conv)).toBe('question');
  await expect(queue.answer(conv, asked, 'Biru')).rejects.toThrow('Jawaban belum tersimpan');
  expect(asked.question?.status).toBe('pending');
  expect(await repo.listQuestions(conv.id)).toHaveLength(0);
  expect(agent.runs).toHaveLength(1);
  expect(queue.holdReason(conv)).toBe('question');

  expect(await queue.answer(conv, asked, 'Biru')).toBe(true);
  await until(() => agent.runs.length === 2, 'follow-up');
  expect(agent.runs[1].options.prompt).toContain('Biru');
  agent.runs[1].release();
  await until(() => agent.runs.length === 3, 'held message runs after the answer');
  agent.runs[2].release();
  await until(() => !conv.running, 'follow-up done');
  const [stored] = await repo.listQuestions(conv.id);
  expect(stored).toMatchObject({ id: asked.question?.id, status: 'answered', answer: 'Biru' });
  const kinds = (await repo.listQueue({ conversationId: conv.id, statuses: ['done'] })).map(item => item.kind).sort();
  expect(kinds).toEqual(['answer', 'message', 'message']);
}));

test('a question dismissed in another window releases its chat without a follow-up (issue #19)', () => withStoreDir(async dir => {
  const { queue, agent, chat, repo } = await setup(dir);
  const conv = chat('/work/a');
  const asked = await askAndFinish(queue, agent, conv, 'tanya aku');
  await repo.dismissQuestion(requireValue(asked.question?.id, 'question id'));
  expect(await queue.answer(conv, asked, 'Biru')).toBe(false);
  expect(asked.question).toMatchObject({ status: 'dismissed' });
  await queue.submit(conv, { prompt: 'pesan berikutnya' });
  await until(() => agent.runs.length === 2, 'ordinary message runs');
  expect(agent.runs[1].options.prompt).toBe('pesan berikutnya');
  agent.runs[1].release();
  await until(() => !conv.running, 'done');
  // listQueue filters by status only, so the kind check happens here.
  const rows = await repo.listQueue({ conversationId: conv.id, statuses: ['queued', 'done'] });
  expect(rows.filter(row => row.kind === 'answer')).toHaveLength(0);
}));

test('a failed dismissal keeps the question pending and can be tried again (issue #19)', () => withStoreDir(async dir => {
  const { queue, agent, chat, repo } = await setup(dir);
  const conv = chat('/work/a');
  const asked = await askAndFinish(queue, agent, conv, 'tanya aku');
  await queue.submit(conv, { prompt: 'pesan berikutnya' });
  failWrites(repo, 'dismissQuestion', 1);
  await expect(queue.dismissQuestion(conv, asked)).rejects.toThrow('belum bisa dilewati');
  expect(asked.question?.status).toBe('pending');
  expect(queue.holdReason(conv)).toBe('question');
  await Bun.sleep(20);
  expect(agent.runs).toHaveLength(1);

  expect(await queue.dismissQuestion(conv, asked)).toBe(true);
  expect(asked.question?.status).toBe('dismissed');
  await until(() => agent.runs.length === 2, 'held message runs after dismissal');
  agent.runs[1].release();
  await until(() => !conv.running, 'done');
}));

test('a question whose row never reached SQLite stays on hold after a reload (issue #19)', () => withStoreDir(async dir => {
  const before = await setup(dir);
  const conv = before.chat('/work/a');
  failWrites(before.repo, 'saveQuestion', Infinity);
  await askAndFinish(before.queue, before.agent, conv, 'tanya aku');
  // The window closes here: the question text was saved with the message, but its row was not.

  const after = await setup(dir);
  const reopened = createConversation({ id: conv.id, persisted: true, loaded: true, cwd: '/work/a', activeModel: 'sonnet' });
  after.store.state.conversations.push(reopened);
  await after.queue.restore();
  reopened.messages = (await after.repo.listMessages(conv.id)).map(mapStoredMessage);
  await after.queue.decorate(reopened);
  const asked = requireValue(reopened.messages.find(message => message.question), 'asked message');
  expect(asked.question).toMatchObject({ status: 'pending' });
  expect(await after.repo.listQuestions(conv.id)).toHaveLength(1);
  expect(after.queue.hasQuestion(conv.id)).toBe(true);
  await after.queue.submit(reopened, { prompt: 'pesan berikutnya' });
  await Bun.sleep(20);
  expect(after.agent.runs).toHaveLength(0);
  expect(after.queue.holdReason(reopened)).toBe('question');
}));

test('a changed permission never joins a running Claude turn with the previous preset', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  const conv = store.getActiveConversation();
  conv.activePermission = 'edit';
  const agent = inputAgent();
  let queue: ReturnType<typeof createTaskQueue>;
  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    scheduleFrame: queueMicrotask,
    startTurn: agent.startTurn,
    onTurnSettled: (c, _agent, message, info) => queue.onSettled(c, message, info),
  });
  queue = createTaskQueue({ store, turns, getChats: () => null, getRepo: () => null });
  await queue.submit(conv, { prompt: 'awal' });
  await until(() => turns.canInput(conv, 'claude'));
  conv.activePermission = 'ask';
  await queue.submit(conv, { prompt: 'tanya dulu' });
  expect(agent.runs[0].added).toHaveLength(0);
  expect(queue.queued(conv.id)).toHaveLength(1);
  expect(queue.canAdd(conv, queue.queued(conv.id)[0])).toBe(false);
  agent.runs[0].finish?.();
  await until(() => agent.runs.length === 2);
  expect(agent.runs[1].options.permission).toBe('ask');
  agent.runs[1].finish?.();
  await until(() => !conv.running);
});
