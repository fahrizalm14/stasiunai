import { expect, test } from 'bun:test';
import { createConversationService } from '../../src/core/conversations.js';
import { openStore } from '../../src/core/store/repo.js';
import type { AgentEvent, AgentId } from '../../src/core/types.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { chatNetworkContext, hasChatNetwork, setChatNetwork } from '../../src/ui/chat-network.js';
import { createConversation, createStore, type Conversation, type Store } from '../../src/ui/state.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createTaskQueue, type RetryConfirmDetails } from '../../src/ui/task-queue.js';
import { createTaskFeatures, type TaskFeaturesDeps } from '../../src/ui/task-wiring.js';
import { applyTurnOutcome, type MessageQuestion } from '../../src/ui/turn-outcome.js';
import { createChatTurns, type TurnDeps } from '../../src/ui/turns.js';
import { withStoreDir } from '../store/fixture.js';
import { withDOM } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { chatMessage, partial } from './partial-fixtures.js';

type StoreRepo = NonNullable<Awaited<ReturnType<typeof openStore>>>;

interface TestRun {
  agent: AgentId;
  options: AgentOptions;
  release: (events?: AgentEvent[]) => void;
}

const nodePlatform = createNodePlatform();

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

function modelCatalog(store: Store) {
  store.state.modelsByAgent.claude = [
    { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium'], variants: { low: 'sonnet-low', medium: 'sonnet' } },
  ];
  store.state.modelsByAgent.codex = [{ id: 'gpt', label: 'GPT', efforts: ['medium'] }];
}

async function setup(dir: string, startTurn?: TurnDeps['startTurn']) {
  const repo = await openStore(nodePlatform, { dir });
  const chats = createConversationService(nodePlatform, repo);
  const store = createStore();
  store.state.platformMode = 'bridge';
  modelCatalog(store);
  const runs: TestRun[] = [];
  const agent: TurnDeps['startTurn'] = startTurn ?? (async function* (_platform, agentId, options) {
    const gate = Promise.withResolvers<AgentEvent[]>();
    const run: TestRun = { agent: agentId, options, release: (events = []) => gate.resolve(events) };
    runs.push(run);
    yield { type: 'session', sessionId: options.sessionId ?? `session-${runs.length}` };
    const events = await gate.promise;
    yield* events;
    if (!events.some(event => event.type === 'done')) yield { type: 'done', status: 'success' };
  });
  let queue: ReturnType<typeof createTaskQueue>;
  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    getChats: () => chats,
    startTurn: agent,
    scheduleFrame: queueMicrotask,
    getPermissionEnv: () => ({ platformKind: 'bridge', accessState: 'granted' }),
    onTurnSettled: (conv, _agent, message, info) => queue.onSettled(conv, message, info),
  });
  const confirmations: RetryConfirmDetails[] = [];
  queue = createTaskQueue({
    store, turns, getRepo: () => repo, getChats: () => chats,
    onRetryNeedsConfirmation: details => { confirmations.push(details); },
  });
  const chat = (fields: Partial<Conversation> = {}) => {
    const conv = createConversation({
      cwd: '/work/a', activeAgent: 'claude', activeModel: 'sonnet', activeEffort: 'low', activePermission: 'read-only', ...fields,
    });
    store.state.conversations.push(conv);
    return conv;
  };
  return { repo, chats, store, queue, runs, chat, confirmations };
}

const until = async (check: () => boolean, label = 'condition') => {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
};

test('ordinary failed turn keeps full retry context and attachment paths across reload', () => withStoreDir(async dir => {
  const first = await setup(dir);
  const conv = first.chat();
  const files = ['/home/.stasiunai/uploads/batch-1/foto.png'];
  await first.queue.submit(conv, {
    prompt: `Periksa gambar\n\nLampiran: ${files[0]}`, titleText: 'Periksa gambar', files,
  });
  await until(() => first.runs.length === 1, 'first run');
  first.runs[0].release([
    { type: 'error', code: 'ECLI', message: 'terputus' },
    { type: 'done', status: 'error' },
  ]);
  await until(() => !conv.running, 'failed');

  const reopened = await setup(dir);
  const messages = (await reopened.repo.listMessages(conv.id)).map(mapStoredMessage);
  const failed = requireValue(messages.findLast(message => message.role === 'assistant'), 'failed message');
  expect(failed.retryContext).toMatchObject({
    prompt: `Periksa gambar\n\nLampiran: ${files[0]}`, files, agent: 'claude',
    model: 'sonnet-low', modelVariants: { low: 'sonnet-low', medium: 'sonnet' },
    effort: 'low', permission: 'read-only', cwd: '/work/a',
  });

  const mirror = reopened.chat({
    id: conv.id, persisted: true, loaded: true, cwd: '/work/b', activeAgent: 'codex',
    activeModel: 'gpt', activePermission: 'edit',
  });
  mirror.messages = messages;
  expect(await reopened.queue.retry(mirror, failed)).toBe(true);
  await until(() => reopened.runs.length === 1, 'retry run');
  expect(reopened.runs[0].agent).toBe('claude');
  expect(reopened.runs[0].options).toMatchObject({
    model: 'sonnet-low', effort: 'low',
    permission: 'read-only', cwd: '/work/a',
  });
  expect(reopened.runs[0].options.prompt).toStartWith(`Periksa gambar\n\nLampiran: ${files[0]}\n\n`);
  expect(reopened.runs[0].options.prompt).toContain('stasiunai-permission');
  const [row] = await reopened.repo.listQueue({ conversationId: conv.id, statuses: ['running'] });
  expect(row).toMatchObject({ kind: 'retry', agent: 'claude', model: 'sonnet-low', cwd: '/work/a', files });
  reopened.runs[0].release();
  await until(() => !mirror.running, 'retry done');
}));

test('a stream that throws still persists retry context', () => withStoreDir(async dir => {
  const { repo, queue, chat } = await setup(dir, () => { throw new Error('spawn failed'); });
  const conv = chat();
  await queue.submit(conv, { prompt: 'lempar' });
  await until(() => !conv.running, 'thrown');
  const [failed] = (await repo.listMessages(conv.id)).filter(row => row.role === 'assistant').map(mapStoredMessage);
  expect(failed.status).toBe('error');
  expect(failed.retryContext).toMatchObject({ prompt: 'lempar', agent: 'claude', cwd: '/work/a' });
}));

test('Plan recovery retries the original request with Auto for one turn', () => withStoreDir(async dir => {
  const { queue, chat, runs } = await setup(dir);
  const conv = chat({ activeAgent: 'codex', activeModel: 'gpt' });
  const prompt = 'Buat catatan';
  const files = ['/p/input.md'];
  await queue.submit(conv, { prompt, files });
  await until(() => runs.length === 1, 'plan run');
  runs[0].release([{ type: 'text', delta: 'Rencana selesai.\n\n\x60\x60\x60stasiunai-permission\nauto\n\x60\x60\x60' }]);
  await until(() => !conv.running, 'plan done');
  const blocked = requireValue(conv.messages.at(-1), 'blocked message');
  expect(blocked.blocked?.actions).toEqual(['change-permission']);
  expect(blocked.retryContext?.files).toEqual(files);

  // An older pending question may be restored while the latest Plan result is in view.
  const olderQuestion: MessageQuestion = { id: 'older-question', prompt: 'Pilih format', options: ['Markdown'], status: 'pending' };
  conv.messages.unshift(chatMessage({ id: 'older-assistant', role: 'assistant', question: olderQuestion }));
  queue.onSettled(conv, chatMessage({ question: olderQuestion, status: 'done' }));
  await queue.submit(conv, { prompt: 'Pesan biasa menunggu jawaban' });
  expect(queue.holdReason(conv)).toBe('question');

  expect(await queue.retry(conv, blocked, { permission: 'edit' })).toBe(true);
  await until(() => runs.length === 2, 'auto run');
  expect(runs[1].options).toMatchObject({ prompt, permission: 'edit', cwd: '/work/a' });
  expect(conv.activePermission).toBe('read-only');
  runs[1].release();
  await until(() => !conv.running, 'auto done');
  expect(olderQuestion.status).toBe('pending');
  expect(queue.holdReason(conv)).toBe('question');
}));

test('a chat network grant is scoped to its conversation and execution context', () => {
  const conv = createConversation({ activeAgent: 'codex', activePermission: 'read-only', cwd: '/work/a' });
  const other = createConversation({ activeAgent: 'codex', activePermission: 'read-only', cwd: '/work/a' });
  const context = chatNetworkContext(conv);
  expect(hasChatNetwork(conv)).toBe(false);
  setChatNetwork(conv, context);
  expect(hasChatNetwork(conv)).toBe(true);
  expect(hasChatNetwork(other)).toBe(false);
  expect(hasChatNetwork(conv, { ...context, permission: 'edit' })).toBe(false);
  expect(hasChatNetwork(conv, { ...context, cwd: '/work/b' })).toBe(false);
  expect(hasChatNetwork(conv, { ...context, agent: 'claude' })).toBe(false);
  setChatNetwork(conv, null);
  expect(hasChatNetwork(conv)).toBe(false);
});

test('revoking chat network access removes the grant from a queued turn', () => withStoreDir(async dir => {
  const { queue, chat, runs } = await setup(dir);
  const conv = chat({ activeAgent: 'codex', activeModel: 'gpt', activePermission: 'ask' });
  setChatNetwork(conv, chatNetworkContext(conv));
  await queue.submit(conv, { prompt: 'Periksa koneksi' });
  await until(() => runs.length === 1, 'first run');
  expect(runs[0].options.networkAccess).toBe(true);
  await queue.submit(conv, { prompt: 'Periksa lagi' });
  setChatNetwork(conv, null);
  runs[0].release();
  await until(() => runs.length === 2, 'queued run');
  expect(runs[1].options.networkAccess).toBeUndefined();
  runs[1].release();
  await until(() => !conv.running, 'finished');
}));

test('Codex Auto in a worktree offers network recovery for npm and gh connection failures', () => {
  const context = { agent: 'codex', permission: 'edit', prompt: 'Ambil dependensi', cwd: '/work/a' };
  for (const detail of [
    'npm error connect EPERM 192.0.2.1:443',
    'npm error connect EACCES 192.0.2.1:443',
    'error connecting to api.github.com',
  ]) {
    for (const networkAccess of [false, true]) {
      const message = chatMessage({ status: 'error', steps: [{ kind: 'command', state: 'error', detail }] });
      expect(applyTurnOutcome(message, context, { protectWrites: true, networkAccess })?.networkIssue)
        .toEqual({ canRetry: !networkAccess });
    }
  }
  const message = chatMessage({ status: 'error', steps: [{ kind: 'command', state: 'error', detail: 'npm error EACCES: permission denied, mkdir /work/a/node_modules' }] });
  expect(applyTurnOutcome(message, context, { protectWrites: true })?.networkIssue).toBeUndefined();
});

test('a DNS failure keeps network recovery after reload and consumes the grant once', () => withStoreDir(async dir => {
  const { queue, chat, runs, repo } = await setup(dir);
  const conv = chat({ activeAgent: 'codex', activeModel: 'gpt', activePermission: 'ask' });
  const prompt = 'Ambil dependensi';
  const files = ['/work/a/catatan.md'];
  await queue.submit(conv, { prompt, files });
  await until(() => runs.length === 1, 'first run');
  runs[0].release([
    { type: 'step', kind: 'command', title: 'npm install', state: 'error', detail: 'getaddrinfo EAI_AGAIN registry.example' },
  ]);
  await until(() => !conv.running, 'first run done');

  const failed = requireValue((await repo.listMessages(conv.id)).map(mapStoredMessage).at(-1), 'failed message');
  expect(failed.networkIssue).toEqual({ canRetry: true });
  expect(failed.retryContext?.files).toEqual(files);
  expect(await queue.retry(conv, failed, { networkAccess: true })).toBe(true);
  await until(() => runs.length === 2, 'approved retry');
  expect(runs[1].options).toMatchObject({ prompt, permission: 'ask', networkAccess: true });
  const [queued] = await repo.listQueue({ conversationId: conv.id, statuses: ['running'] });
  expect(queued).toMatchObject({ networkAccess: true, files });
  runs[1].release([{ type: 'error', code: 'ECLI', message: 'Could not resolve host: registry.example' }]);
  await until(() => !conv.running, 'approved retry done');
  const again = requireValue(conv.messages.at(-1), 'retried message');
  expect(again.networkIssue).toEqual({ canRetry: false });

  expect(await queue.retry(conv, again)).toBe(true);
  await until(() => runs.length === 3, 'ordinary retry');
  expect(runs[2].options.networkAccess).toBeUndefined();
  runs[2].release();
  await until(() => !conv.running, 'ordinary retry done');
}));

test('a stream that ends without a terminal event still persists retry context', () => withStoreDir(async dir => {
  const { repo, queue, chat } = await setup(dir, () => (async function* (): AsyncGenerator<AgentEvent> { yield { type: 'text', delta: 'sebagian' }; })());
  const conv = chat();
  await queue.submit(conv, { prompt: 'tanpa terminal' });
  await until(() => !conv.running, 'no terminal');
  const [failed] = (await repo.listMessages(conv.id)).filter(row => row.role === 'assistant').map(mapStoredMessage);
  expect(failed.status).toBe('error');
  expect(failed.retryContext).toMatchObject({ prompt: 'tanpa terminal', agent: 'claude', cwd: '/work/a' });
}));

test('legacy failure uses linked queue row and asks before using an unrecorded folder', () => withStoreDir(async dir => {
  const { repo, queue, chat, runs, confirmations } = await setup(dir);
  const saved = await repo.createConversation({ title: 'lama' });
  if (!saved) throw new Error('Expected saved conversation');
  const conv = chat({ id: saved.id, persisted: true, activeAgent: 'claude' });
  const queued = await repo.enqueueTurn({
    conversationId: conv.id, prompt: 'lama', files: ['/home/.stasiunai/uploads/u/a.png'],
    agent: 'claude', model: 'sonnet-low', effort: 'low', permission: 'edit', cwd: '/work/a',
  });
  const turnInput = {
    conversationId: conv.id, agent: 'claude', model: 'sonnet', effort: 'low', prompt: 'lama',
    files: queued.item.files, queueId: queued.item.id,
  };
  const turn = await repo.insertTurn(turnInput);
  await repo.saveTurn({ ...turnInput, ...turn }, { text: '', steps: [], usage: null, status: 'error' }, null);
  await repo.finishQueued(queued.item.id, 'error');
  const [failed] = (await repo.listMessages(conv.id)).filter(row => row.role === 'assistant').map(mapStoredMessage);
  conv.messages = [...(await repo.listMessages(conv.id)).map(mapStoredMessage)];
  conv.activeAgent = 'codex';
  conv.cwd = '/work/b';
  expect(await queue.retry(conv, failed)).toBe(true);
  await until(() => runs.length === 1, 'linked retry');
  expect(runs[0].options).toMatchObject({ cwd: '/work/a', model: 'sonnet-low', effort: 'low', permission: 'edit' });
  runs[0].release();
  await until(() => !conv.running, 'linked done');

  // No metadata and no queue row: only the historical agent/model/prompt/files are known.
  const legacy = chat({ activeAgent: 'codex', activeModel: 'gpt', cwd: '/work/b' });
  legacy.messages = [
    chatMessage({ id: 'u1', role: 'user', createdAt: 1, text: 'lama\n\nLampiran: /home/.stasiunai/uploads/u/old.png' }),
    chatMessage({ id: 'a1', role: 'assistant', createdAt: 2, text: '', agent: 'claude', model: 'sonnet', effort: 'low',
      status: 'error', error: { message: 'gagal' } }),
  ];
  const target = legacy.messages[1];
  expect(await queue.retry(legacy, target)).toBe(false);
  expect(runs).toHaveLength(1);
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0].context).toMatchObject({
    agent: 'claude', model: 'sonnet', effort: 'low', cwd: '/work/b',
    files: ['/home/.stasiunai/uploads/u/old.png'],
  });
  expect(await queue.retry(legacy, target, { confirmContext: true, permission: 'full' })).toBe(true);
  await until(() => runs.length === 2, 'confirmed legacy retry');
  expect(runs[1].options).toMatchObject({
    prompt: 'lama\n\nLampiran: /home/.stasiunai/uploads/u/old.png',
    cwd: '/work/b', model: 'sonnet', effort: 'low', permission: 'full',
  });
  runs[1].release();
  await until(() => !legacy.running, 'legacy done');
}));

const retryRows = async (repo: StoreRepo, conversationId: string) => (await repo.listQueue({
  conversationId, statuses: ['queued', 'running', 'done', 'error', 'stopped', 'interrupted'],
})).filter(row => row.kind === 'retry');

test('one retry inserts and spawns once even when clicked twice', () => withStoreDir(async dir => {
  const { repo, queue, chat, runs } = await setup(dir);
  const conv = chat();
  await queue.submit(conv, { prompt: 'sekali' });
  await until(() => runs.length === 1, 'first');
  runs[0].release([{ type: 'error', code: 'ECLI', message: 'gagal' }, { type: 'done', status: 'error' }]);
  await until(() => !conv.running, 'failed');
  const failed = requireValue(conv.messages.findLast(message => message.role === 'assistant'), 'failed message');
  const [first, second] = await Promise.all([queue.retry(conv, failed), queue.retry(conv, failed)]);
  expect([first, second].filter(Boolean)).toHaveLength(1);
  expect(requireValue(await repo.getMessage(requireValue(failed.storedId, 'storedId')), 'stored message').status).toBe('superseded');
  await until(() => runs.length === 2, 'one retry');
  expect(runs).toHaveLength(2);
  runs[1].release();
  await until(() => !conv.running, 'done');
  expect(runs).toHaveLength(2);
  expect((await retryRows(repo, conv.id))).toHaveLength(1);

  // A later, deliberate retry of the same failed message is a new attempt, not a silent no-op.
  expect(await queue.retry(conv, failed)).toBe(true);
  await until(() => runs.length === 3, 'second attempt');
  runs[2].release();
  await until(() => !conv.running, 'second done');
  expect((await retryRows(repo, conv.id))).toHaveLength(2);
}));

test('successful retry clears the interrupted alert after a reload', () => withStoreDir(async dir => {
  const first = await setup(dir);
  const conv = first.chat();
  await first.queue.submit(conv, { prompt: 'putus saat reload' });
  await until(() => first.runs.length === 1, 'hanging run');

  // Reload: the running row has no live process, so restore marks it interrupted.
  const reopened = await setup(dir);
  await reopened.queue.restore();
  const reloaded = reopened.chat({ id: conv.id, persisted: true });
  reloaded.messages = (await reopened.repo.listMessages(conv.id)).map(mapStoredMessage);
  await reopened.queue.decorate(reloaded);
  expect(reopened.queue.interruptedFor(conv.id)).toHaveLength(1);
  const cut = requireValue(reloaded.messages.findLast(message => message.role === 'assistant'), 'interrupted message');
  expect(cut.interruptedTaskId).toBeTruthy();

  expect(await reopened.queue.retry(reloaded, cut)).toBe(true);
  expect(reopened.queue.interruptedFor(conv.id)).toHaveLength(0);
  await until(() => reopened.runs.length === 1, 'retry run');
  reopened.runs[0].release();
  await until(() => !reloaded.running, 'retry done');

  // The alert must not come back after another reload.
  const again = await setup(dir);
  await again.queue.restore();
  expect(again.queue.interruptedFor(conv.id)).toHaveLength(0);
}));

test('declining network access survives reload without losing retry data', () => withStoreDir(async dir => {
  const { queue, chat, runs, repo, store } = await setup(dir);
  const conv = chat();
  await queue.submit(conv, { prompt: 'Periksa situs' });
  await until(() => runs.length === 1);
  runs[0].release([{ type: 'error', code: 'EHOSTUNREACH', message: 'offline' }]);
  await until(() => !conv.running);
  const message = requireValue(conv.messages.at(-1), 'failed message');
  const id = requireValue(message.storedId, 'storedId');
  expect(mapStoredMessage(requireValue(await repo.getMessage(id), 'stored message')).networkIssue?.canRetry).toBe(true);
  store.state.activeConversationId = conv.id;
  await withDOM(async () => {
    const tasks = createTaskFeatures(partial<TaskFeaturesDeps>({ store, persistence: { getRepo: () => repo } }));
    expect(await tasks.messageHandlers.onDenyNetwork?.(message.id)).toBe(true);
  });
  expect(message.networkIssue).toBeUndefined();
  const restored = mapStoredMessage(requireValue(await repo.getMessage(id), 'restored message'));
  expect(restored.networkIssue).toBeUndefined();
  expect(restored.retryContext?.prompt).toBe('Periksa situs');
  expect(await queue.retry(conv, restored, { networkAccess: true })).toBe(false);
}));

test('a question after a network retry does not extend a one-turn grant', () => withStoreDir(async dir => {
  const { queue, chat, runs } = await setup(dir);
  const conv = chat();
  await queue.submit(conv, { prompt: 'Periksa situs', networkAccess: true });
  await until(() => runs.length === 1);
  expect(runs[0].options.networkAccess).toBe(true);
  runs[0].release([{ type: 'text', delta: '\x60\x60\x60stasiunai-question\nWarna?\n- Merah\n- Biru\n\x60\x60\x60' }]);
  await until(() => !conv.running);
  expect(await queue.answer(conv, requireValue(conv.messages.at(-1), 'question message'), 'Merah')).toBe(true);
  await until(() => runs.length === 2);
  expect(runs[1].options.networkAccess).toBeUndefined();
  runs[1].release();
  await until(() => !conv.running);
}));
