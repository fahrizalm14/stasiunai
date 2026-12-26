import { expect, test } from 'bun:test';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();
const base = { agent: 'claude', model: 'sonnet', permission: 'edit', cwd: '/tmp/a' };

test('queue rows are idempotent per client key and start exactly once', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  const first = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'satu', clientKey: 'k1', files: ['/tmp/a/x.png'] });
  const duplicate = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'satu', clientKey: 'k1' });
  expect(first.created).toBe(true);
  expect(duplicate.created).toBe(false);
  expect(duplicate.item.id).toBe(first.item.id);
  expect(first.item).toMatchObject({ prompt: 'satu', files: ['/tmp/a/x.png'], status: 'queued', remote: false });

  const second = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'dua', clientKey: 'k2' });
  expect((await store.listQueue({ conversationId: chat.id })).map(item => item.prompt)).toEqual(['satu', 'dua']);

  const turn = await store.insertTurn({ ...base, conversationId: chat.id, prompt: 'satu', queueId: first.item.id });
  expect(turn.assistantMessageId).toBeString();
  await expect(store.insertTurn({ ...base, conversationId: chat.id, prompt: 'satu', queueId: first.item.id }))
    .rejects.toMatchObject({ code: 'EQUEUE' });
  expect((await store.listMessages(chat.id)).map(row => row.text)).toEqual(['satu', '']);
  expect(await store.getQueued(first.item.id)).toMatchObject({ status: 'running', assistantMessageId: turn.assistantMessageId });

  expect(await store.cancelQueued(first.item.id)).toBe(false);
  expect(await store.cancelQueued(second.item.id)).toBe(true);
  await expect(store.insertTurn({ ...base, conversationId: chat.id, prompt: 'dua', queueId: second.item.id }))
    .rejects.toMatchObject({ code: 'EQUEUE' });

  const third = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'tiga' });
  const recovered = await store.recoverQueue();
  expect(recovered.map(row => row.id)).toEqual([first.item.id]);
  expect((await store.getMessage(turn.assistantMessageId)).status).toBe('interrupted');
  expect((await store.listQueue({ conversationId: chat.id })).map(item => [item.prompt, item.status]))
    .toEqual([['satu', 'interrupted'], ['tiga', 'queued']]);
  expect(await store.finishQueued(third.item.id, 'done')).toBe(false);
  expect(await store.dismissInterrupted(first.item.id)).toBe(true);
}));

test('worktree recovery retargets or cancels only queued rows of one chat in the old folder', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  const other = await store.createConversation({});
  const oldCwd = '/old/worktree';
  const first = await store.enqueueTurn({
    ...base, conversationId: chat.id, prompt: 'satu', cwd: oldCwd, files: ['/tmp/a.png'],
  });
  const second = await store.enqueueTurn({
    ...base, conversationId: chat.id, prompt: 'dua', cwd: oldCwd, agent: 'codex',
  });
  const differentCwd = await store.enqueueTurn({
    ...base, conversationId: chat.id, prompt: 'beda folder', cwd: '/other/folder',
  });
  const otherChat = await store.enqueueTurn({
    ...base, conversationId: other.id, prompt: 'chat lain', cwd: oldCwd,
  });
  const running = await store.enqueueTurn({
    ...base, conversationId: chat.id, prompt: 'sedang jalan', cwd: oldCwd,
  });
  await store.insertTurn({ ...base, conversationId: chat.id, prompt: 'sedang jalan', cwd: oldCwd, queueId: running.item.id });
  const done = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'selesai', cwd: oldCwd });
  await store.completeQueued(done.item.id);

  const moved = await store.retargetQueued({ conversationId: chat.id, fromCwd: oldCwd, toCwd: '/project' });
  expect(moved.map(row => row.id).sort()).toEqual([first.item.id, second.item.id].sort());
  expect(moved.every(row => row.status === 'queued' && row.cwd === '/project')).toBe(true);
  const rows = new Map((await store.listQueue({
    conversationId: chat.id, statuses: ['queued', 'running', 'done'],
  })).map(row => [row.id, row]));
  expect(rows.get(first.item.id)).toMatchObject({
    prompt: 'satu', cwd: '/project', files: ['/tmp/a.png'], agent: 'claude', status: 'queued',
  });
  expect(rows.get(second.item.id)).toMatchObject({
    prompt: 'dua', cwd: '/project', agent: 'codex', status: 'queued',
  });
  expect(rows.get(differentCwd.item.id).cwd).toBe('/other/folder');
  expect(rows.get(running.item.id)).toMatchObject({ cwd: oldCwd, status: 'running' });
  expect(rows.get(done.item.id)).toMatchObject({ cwd: oldCwd, status: 'done' });
  expect(await store.getQueued(otherChat.item.id)).toMatchObject({ cwd: oldCwd, status: 'queued' });

  const third = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'tiga', cwd: oldCwd });
  const cancelled = await store.cancelQueuedAt({ conversationId: chat.id, cwd: oldCwd });
  expect(cancelled.map(row => row.id)).toEqual([third.item.id]);
  expect(cancelled[0]).toMatchObject({ conversationId: chat.id, status: 'cancelled' });
  expect((await store.getQueued(third.item.id)).status).toBe('cancelled');
  expect((await store.getQueued(differentCwd.item.id)).status).toBe('queued');
  expect((await store.getQueued(otherChat.item.id)).status).toBe('queued');
  expect(await store.getQueued(first.item.id)).toMatchObject({ status: 'queued', cwd: '/project' });
}));

test('answering a question queues one follow-up ahead of ordinary messages', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'pesan biasa' });
  const question = await store.saveQuestion({
    conversationId: chat.id, prompt: 'Pilih warna?', options: ['Merah', 'Biru'], context: { agent: 'codex' },
  });
  expect(await store.listPendingQuestionChats()).toEqual([chat.id]);
  const followUp = { ...base, conversationId: chat.id, prompt: 'Jawaban: Biru' };
  const [a, b] = await Promise.all([
    store.answerQuestion(question.id, 'Biru', followUp),
    store.answerQuestion(question.id, 'Merah', followUp),
  ]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  const queue = await store.listQueue({ conversationId: chat.id });
  expect(queue.map(item => [item.kind, item.prompt])).toEqual([['answer', 'Jawaban: Biru'], ['message', 'pesan biasa']]);
  const [saved] = await store.listQuestions(chat.id);
  expect(saved).toMatchObject({ status: 'answered', options: ['Merah', 'Biru'], context: { agent: 'codex' } });
  expect(['Biru', 'Merah']).toContain(saved.answer);
  expect(await store.listPendingQuestionChats()).toEqual([]);
}));

test('quota snapshots keep the newest observation and message metadata round-trips', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const row = { provider: 'codex', modelGroup: 'Codex', windowKind: '5h', remaining: 0.4, resetsAt: null, status: 'allowed', source: 'rollout' };
  expect(await store.saveQuotaSnapshots([{ ...row, observedAt: 2000 }])).toBe(1);
  expect(await store.saveQuotaSnapshots([{ ...row, remaining: 0.9, observedAt: 1000 }])).toBe(0);
  expect((await store.listQuotaSnapshots('codex'))[0]).toMatchObject({ remaining: 0.4, observedAt: 2000, account: '' });
  await store.saveQuotaSnapshots([{ ...row, remaining: 0.1, observedAt: 3000 }]);
  expect((await store.listQuotaSnapshots())[0].remaining).toBe(0.1);

  const chat = await store.createConversation({});
  const turn = await store.insertTurn({ ...base, conversationId: chat.id, prompt: 'x' });
  await store.saveTurn({ ...base, conversationId: chat.id, assistantMessageId: turn.assistantMessageId },
    { text: 'ok', steps: [], usage: null, status: 'blocked', meta: { blocked: { action: 'Write' } } }, null);
  expect(await store.getMessage(turn.assistantMessageId)).toMatchObject({ status: 'blocked', meta: { blocked: { action: 'Write' } } });
  const updated = await store.updateConversation(chat.id, { worktreePath: '/tmp/wt', worktreeBase: 'abc', worktreeRepo: '/tmp/repo' });
  expect(updated).toMatchObject({ worktreePath: '/tmp/wt', worktreeBase: 'abc', worktreeRepo: '/tmp/repo' });
}));

test('recoverQueue keeps rows and messages still owned by a live host session', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chat = await store.createConversation({});
  const live = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'hidup' });
  const gone = await store.enqueueTurn({ ...base, conversationId: chat.id, prompt: 'hilang' });
  const liveTurn = await store.insertTurn({ ...base, conversationId: chat.id, prompt: 'hidup', queueId: live.item.id });
  const goneTurn = await store.insertTurn({ ...base, conversationId: chat.id, prompt: 'hilang', queueId: gone.item.id });

  const recovered = await store.recoverQueue({ keep: [live.item.id] });
  expect(recovered.map(row => row.id)).toEqual([gone.item.id]);
  expect((await store.getMessage(liveTurn.assistantMessageId)).status).toBe('streaming');
  expect((await store.getMessage(goneTurn.assistantMessageId)).status).toBe('interrupted');
  expect(await store.getQueued(live.item.id)).toMatchObject({ status: 'running' });
  expect(await store.getQueued(gone.item.id)).toMatchObject({ status: 'interrupted' });
  // Without a live host session the row is interrupted as before.
  expect((await store.recoverQueue()).map(row => row.id)).toEqual([live.item.id]);
}));
