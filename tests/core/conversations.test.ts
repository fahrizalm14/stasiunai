import { expect, test } from 'bun:test';
import { checkpointDelay, createConversationService } from '../../src/core/conversations.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import * as agy from '../../src/core/agents/agy.js';
import { openStore } from '../../src/core/store/repo.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import { createWorkspaceFiles } from '../../src/core/workspace-files.js';
import { createFakePlatform, type FakeScenarioInput } from '../../src/platform/fake.js';
import { createNodePlatform } from '../../src/platform/node.js';
import type { Platform } from '../../src/platform/contract.js';
import type { AgentEvent } from '../../src/core/types.js';
import { must } from '../platform/mock.js';
import { withStoreDir } from '../store/fixture.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';

type Store = Awaited<ReturnType<typeof openStore>>;
type TurnOutput = Parameters<Store['saveTurn']>[1];
type LineAdapter = { parseLine: (line: string, state: Record<string, unknown>) => AgentEvent[] };

const platform = createNodePlatform();

test('the final save retries when the hidden window becomes visible', async () => {
  const previousDocument = globalThis.document;
  const doc = Object.assign(new EventTarget(), { hidden: true });
  // Minimal Document stub covering hidden state and visibilitychange events.
  globalThis.document = doc as unknown as Document;
  let attempts = 0;
  const failed = Promise.withResolvers<void>();
  const saved: TurnOutput[] = [];
  const partialStore: Partial<Store> = {
    insertTurn: async () => ({ assistantMessageId: 'answer', userMessageId: 'user', title: '', createdAt: 0, updatedAt: 0, sessionId: undefined }),
    async saveTurn(_turn, output) {
      if (++attempts === 1) {
        failed.resolve();
        throw Object.assign(new Error('Window hidden'), { code: 'ENOTSUP' });
      }
      saved.push(output);
    },
  };
  const chats = createConversationService(platform, partialStore as Store);
  try {
    const turn = await chats.beginTurn({ conversationId: 'chat', agent: 'claude', cwd: '/', prompt: 'Uji' });
    chats.recordEvent(turn, { type: 'text', delta: 'Jawaban' });
    const finished = chats.recordEvent(turn, { type: 'done', status: 'success' });
    await failed.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(attempts).toBe(1);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await finished;
    expect(attempts).toBe(2);
    expect(saved).toMatchObject([{ text: 'Jawaban', status: 'done' }]);
  } finally {
    if (previousDocument === undefined) delete (globalThis as { document?: Document }).document;
    else globalThis.document = previousDocument;
  }
});

test('all adapters retain bounded tool output and step identity from streaming to reopened history', () => withStoreDir(async dir => {
  const output = 'hasil panjang '.repeat(2_000);
  const encoded = 'QXNk'.repeat(300);
  const claudeRecord = (type: string, block: Record<string, unknown>) => ({ type, message: { content: [block] } });
  const codexRecord = (stage: string, aggregated_output: string) => ({
    type: `item.${stage}`, item: { type: 'command_execution', id: 'tool', command: 'ls', aggregated_output },
  });
  const agyRecord = (state: string, toolOutput?: string) => ({
    event: 'step_update', step_update: { step_type: 'tool', step_index: 1, state,
      tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: toolOutput } },
  });
  const cases: Array<[string, LineAdapter, Record<string, unknown>, Record<string, unknown>]> = [
    ['claude', claude,
      claudeRecord('assistant', { type: 'tool_use', id: 'tool', name: 'Bash', input: { command: 'ls' } }),
      claudeRecord('user', { type: 'tool_result', tool_use_id: 'tool', content: [
        { type: 'image', source: { type: 'base64', data: 'QUJDRA==' } },
        { type: 'text', text: encoded + ' ' + output },
      ] })],
    ['codex', codex, codexRecord('started', ''), codexRecord('completed', output)],
    ['agy', agy, agyRecord('ACTIVE'), agyRecord('DONE', output)],
  ];
  const store = await openStore(platform, { dir });
  const checkpoints = new Map<string, PromiseWithResolvers<void>>();
  let claudeCheckpointFailed = false;
  let codexFinalResultLost = false;
  const chats = createConversationService(platform, {
    ...store,
    async saveTurn(...args: Parameters<Store['saveTurn']>) {
      if (args[0].agent === 'claude' && !claudeCheckpointFailed) {
        claudeCheckpointFailed = true;
        throw new Error('SQLite temporarily unavailable');
      }
      await store.saveTurn(...args);
      if (args[0].agent === 'codex' && args[1].status === 'done' && !codexFinalResultLost) {
        codexFinalResultLost = true;
        throw new Error('SQLite response lost after commit');
      }
      if (args[1].status === 'streaming') checkpoints.get(args[0].agent)?.resolve();
    },
  });
  await Promise.all(cases.map(async ([agent, adapter, started, completed]) => {
    const checkpoint = Promise.withResolvers<void>();
    checkpoints.set(agent, checkpoint);
    const state: Record<string, unknown> = {};
    const chat = must(await chats.create(), 'chat');
    const turn = await chats.beginTurn({ conversationId: chat.id, agent, cwd: dir, prompt: 'Uji' });
    for (const event of adapter.parseLine(JSON.stringify(started), state)) chats.recordEvent(turn, event);
    await checkpoint.promise;
    const before = must(await store.getMessage(turn.assistantMessageId), 'before message').steps;
    expect(before).toHaveLength(1);
    expect(before[0].state).toBe('running');
    for (const event of adapter.parseLine(JSON.stringify(completed), state)) chats.recordEvent(turn, event);
    chats.recordEvent(turn, { type: 'text', delta: 'Jawaban akhir' });
    await chats.recordEvent(turn, { type: 'done', status: 'success' });
    const reopened = must(await chats.open(chat.id), 'opened chat');
    const history = mapStoredMessage(must(reopened.messages.at(-1), 'last message'));
    const steps = must(history.steps, 'history.steps');
    expect(history.text).toBe('Jawaban akhir');
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ id: before[0].id, state: 'done' });
    expect(steps[0].detail.length).toBeLessThanOrEqual(16_384);
    expect(steps[0].detail.endsWith('(keluaran dipotong)')).toBe(true);
    if (agent === 'claude') {
      expect(steps[0].detail).toContain('[payload disembunyikan]');
      expect(steps[0].detail).not.toContain(encoded);
      expect(steps[0].detail).not.toContain('QUJDRA==');
    }
  }));
}), 15_000);

test('a late task update is persisted in its original reply after the main turn closes', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const chat = must(await chats.create(), 'chat');
  const turn = await chats.beginTurn({ conversationId: chat.id, cwd: dir, agent: 'claude', prompt: 'Uji' });
  const background: Extract<AgentEvent, { type: 'step' }> = { type: 'step', kind: 'tool', title: 'Subagen', detail: '', key: 'agent-1', background: true, state: 'running' };
  chats.recordEvent(turn, { ...background, title: 'Agent', background: false });
  chats.recordEvent(turn, background);
  chats.recordEvent(turn, { type: 'text', delta: 'Jawaban utama' });
  await chats.recordEvent(turn, { type: 'done', status: 'success' });
  const running = must(await store.getMessage(turn.assistantMessageId), 'running message');
  expect(running.steps).toMatchObject([{ title: 'Subagen', background: true, state: 'running' }]);
  await chats.recordEvent(turn, { ...background, state: 'done', detail: 'Hasil subtugas' });
  await Promise.all([
    chats.recordEvent(turn, { type: 'text', delta: '\nHasil' }),
    chats.recordEvent(turn, { type: 'text', delta: ' lanjutan' }),
  ]);
  const read: Extract<AgentEvent, { type: 'step' }> = { type: 'step', kind: 'file', title: 'Baca', detail: '', key: 'read-1', state: 'running' };
  chats.recordEvent(turn, read);
  await chats.recordEvent(turn, { ...read, state: 'done' });
  const reopened = must(await createConversationService(platform, await openStore(platform, { dir })).open(chat.id), 'reopened');
  expect(reopened.messages[1]).toMatchObject({ text: 'Jawaban utama\nHasil lanjutan', status: 'done', steps: [
    { id: running.steps[0].id, background: true, state: 'done', detail: 'Hasil subtugas' },
    { title: 'Baca', state: 'done' },
  ] });
}));

test('persists fake agent turns, then resumes A after switching A → B → A', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const requests: FakeScenarioInput[] = [];
  const fake = createFakePlatform({
    delay: 0, chunkSize: 4096,
    scenario(request) {
      requests.push(request);
      return request.agent === 'codex' ? 'read' : undefined;
    },
  });
  const chat = must(await chats.create(), 'chat');
  const prompt = '😺'.repeat(59) + 'AB';

  async function run(agent: string, adapter: { run: typeof claude.run }, promptText: string) {
    const turn = await chats.beginTurn({
      conversationId: chat.id, agent, prompt: promptText, cwd: dir, permission: 'edit',
    });
    expect(await store.getMessage(turn.userMessageId)).toMatchObject({ role: 'user', text: promptText });
    expect(await store.getMessage(turn.assistantMessageId)).toMatchObject({ agent, status: 'streaming', text: '' });
    for await (const event of adapter.run(fake, {
      ...turn,
      model: turn.model ?? undefined,
      effort: turn.effort ?? undefined,
      permission: 'edit',
    })) await chats.recordEvent(turn, event);
    return turn;
  }

  const first = await run('claude', claude, prompt);
  const second = await run('codex', codex, 'Baca file');
  const third = await run('claude', claude, 'Lanjutkan');
  expect([first.sessionId, second.sessionId]).toEqual([undefined, undefined]);
  expect(requests.map(({ agent, resume }) => [agent, resume])).toEqual([
    ['claude', false], ['codex', false], ['claude', true],
  ]);
  expect(requests[2].args).toContain(must(third.sessionId, 'third.sessionId'));

  const reopened = createConversationService(platform, await openStore(platform, { dir }));
  const { conversation, messages, sessions } = must(await reopened.open(chat.id), 'reopened');
  expect(conversation.title).toBe('😺'.repeat(59) + 'AB');
  expect(third.sessionId).toBe(sessions.claude);
  expect(sessions.codex).toBeTruthy();
  expect(sessions.claude).not.toBe(sessions.codex);
  expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  expect(messages[1]).toMatchObject({ status: 'done', text: 'pong' });
  expect(messages[3]).toMatchObject({ status: 'done', usage: { inputTokens: expect.any(Number) } });
  expect(messages[3].answerOffset).toBeGreaterThan(0);
  expect(messages[3].text.slice(messages[3].answerOffset).trim()).not.toBe(messages[3].text.trim());
  expect(messages[3].steps.length).toBeGreaterThan(0);
  expect(messages[5].agentSessionId).toBe(messages[1].agentSessionId);
  expect(messages[5].agentSessionId).not.toBe(messages[3].agentSessionId);
  expect(messages[5].text).toContain('pong');
}));

test('large checkpoints wait longer, within fixed limits', () => {
  expect(checkpointDelay(0)).toBe(500);
  expect(checkpointDelay(32_000)).toBe(500);
  expect(checkpointDelay(128_000)).toBe(2_000);
  expect(checkpointDelay(3_000_000)).toBe(5_000);
});

test('a large checkpoint delays the next one, and the final save does not wait', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  let writes = 0;
  const first = Promise.withResolvers<void>();
  const chats = createConversationService(platform, {
    ...store,
    async saveTurn(...args: Parameters<Store['saveTurn']>) {
      await store.saveTurn(...args);
      if (++writes === 1) first.resolve();
    },
  });
  const chat = must(await chats.create({}), 'chat');
  const turn = await chats.beginTurn({ conversationId: chat.id, agent: 'claude', prompt: 'Halo', cwd: dir });
  chats.recordEvent(turn, { type: 'text', delta: 'a'.repeat(400_000) });
  await first.promise;
  chats.recordEvent(turn, { type: 'text', delta: 'b' });
  await new Promise(resolve => setTimeout(resolve, 900));
  expect(writes).toBe(1);
  await chats.recordEvent(turn, { type: 'done', status: 'success' });
  expect(writes).toBe(2);
  expect(must(await store.getMessage(turn.assistantMessageId), 'reply').text.at(-1)).toBe('b');
}));

test('writes batches during streaming and flushes the final snapshot after a pending write', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const batchStarted = Promise.withResolvers<void>();
  const releaseBatch = Promise.withResolvers<void>();
  let writes = 0;
  const stepChanges: Array<Parameters<Store['saveTurn']>[3]> = [];
  const chats = createConversationService(platform, {
    ...store,
    async saveTurn(...args: Parameters<Store['saveTurn']>) {
      stepChanges.push(args[3]);
      if (++writes === 1) {
        await store.saveTurn(...args);
        batchStarted.resolve();
        await releaseBatch.promise;
      } else await store.saveTurn(...args);
    },
  });
  const chat = must(await chats.create({ title: 'Judul pilihan' }), 'chat');
  const turn = await chats.beginTurn({ conversationId: chat.id, agent: 'claude', prompt: 'Halo', cwd: dir });
  chats.recordEvent(turn, { type: 'session', sessionId: 'session-a' });
  for (let index = 0; index < 60; index++) chats.recordEvent(turn, { type: 'text', delta: 'a' });
  chats.recordEvent(turn, { type: 'step', kind: 'tool', title: 'Baca', detail: 'File', state: 'running' });
  chats.recordEvent(turn, { type: 'step', kind: 'tool', title: 'Periksa', detail: 'Ringkas', state: 'done' });
  expect(writes).toBe(0);
  await batchStarted.promise;
  try {
    const partial = must(await chats.open(chat.id), 'partial');
    expect(partial.conversation.title).toBe('Judul pilihan');
    expect(partial.sessions).toEqual({ claude: 'session-a' });
    expect(partial.messages[1]).toMatchObject({ status: 'streaming', text: 'a'.repeat(60) });
    chats.recordEvent(turn, { type: 'text', delta: 'b' });
    chats.recordEvent(turn, { type: 'step', kind: 'tool', title: 'Baca', detail: '', state: 'done' });
    chats.recordEvent(turn, { type: 'usage', inputTokens: 9, outputTokens: 2 });
    const completed = chats.recordEvent(turn, { type: 'done', status: 'success' });
    expect(writes).toBe(1);
    releaseBatch.resolve();
    await completed;
    expect(writes).toBe(2);
    expect(stepChanges[0]).toBeUndefined();
    expect(Object.keys(must(stepChanges[1], 'stepChanges[1]'))).toEqual(['0']);
    expect(await store.getMessage(turn.assistantMessageId)).toMatchObject({
      text: 'a'.repeat(60) + 'b', status: 'done', usage: { inputTokens: 9, outputTokens: 2 },
      steps: [
        { id: partial.messages[1].steps[0].id, kind: 'tool', title: 'Baca', detail: 'File', state: 'done', textOffset: 60 },
        partial.messages[1].steps[1],
      ],
    });
    await chats.recordEvent(turn, { type: 'done', status: 'error' });
    expect(writes).toBe(2);
  } finally {
    releaseBatch.resolve();
  }
}));

test('retains failed and stopped turns with their partial output', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const chat = must(await chats.create(), 'chat');
  for (const status of ['error', 'stopped'] as const) {
    const turn = await chats.beginTurn({ conversationId: chat.id, agent: 'claude', prompt: status, cwd: dir });
    chats.recordEvent(turn, { type: 'text', delta: 'Sebagian' });
    chats.recordEvent(turn, { type: 'error', code: 'TEST', message: 'Gagal' });
    await chats.recordEvent(turn, { type: 'done', status: status === 'error' ? 'success' : 'stopped' });
    expect(await store.getMessage(turn.assistantMessageId)).toMatchObject({ text: 'Sebagian', status });
  }
  const { conversation, messages } = must(await chats.open(chat.id), 'opened');
  expect(conversation.title).toBe('error');
  await store.deleteMessage(messages[0].id);
  expect((await chats.list({ query: 'error' })).map(row => row.id)).toEqual([chat.id]);
}));

test('sorts pinned chats by their original activity and removes by archiving', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const older = must(await store.createConversation({ title: 'Rapat awal', createdAt: 1 }), 'older');
  const newer = must(await store.createConversation({ title: 'Rapat berikut', createdAt: 2 }), 'newer');
  const latest = must(await store.createConversation({ title: 'Rapat terakhir', createdAt: 3 }), 'latest');
  await chats.pin(newer.id);
  expect(must(await chats.pin(older.id), 'pin older').updatedAt).toBe(1);
  expect((await chats.list({ query: 'rapat' })).map(row => row.id)).toEqual([newer.id, older.id, latest.id]);
  expect(must(await chats.pin(older.id, false), 'unpin older').updatedAt).toBe(1);
  expect((await chats.list()).map(row => row.id)).toEqual([newer.id, latest.id, older.id]);
  expect(await chats.remove(newer.id)).toMatchObject({ archived: true, updatedAt: 2 });
  expect(must(await chats.open(newer.id), 'open newer').conversation.archived).toBe(true);
  expect((await chats.list({ archived: true, query: 'rapat' })).map(row => row.id)).toEqual([newer.id]);
  expect(must(await chats.archive(newer.id, false), 'unarchive newer').updatedAt).toBe(2);
  expect(must(await chats.rename(older.id, 'Pencatatan'), 'rename older').title).toBe('Pencatatan');
  expect((await chats.list({ query: 'pencatatan' })).map(row => row.id)).toEqual([older.id]);
}));

test('delete permanently removes a chat with its messages from storage and search', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const chat = must(await store.createConversation({ title: 'Hapus saya', createdAt: 1 }), 'chat');
  const keep = must(await store.createConversation({ title: 'Tetap ada', createdAt: 2 }), 'keep');
  await store.addMessage({ conversationId: chat.id, role: 'user', text: 'pesan rahasia', createdAt: 3 });
  expect((await chats.list({ query: 'rahasia' })).map(row => row.id)).toEqual([chat.id]);
  expect(await chats.delete(chat.id)).toBe(true);
  expect(await chats.delete(chat.id)).toBe(false);
  expect(await chats.open(chat.id)).toBeNull();
  expect(await chats.list({ query: 'rahasia' })).toEqual([]);
  expect((await chats.list({ archived: null })).map(row => row.id)).toEqual([keep.id]);
}));

test('opens and permanently deletes history larger than the SQLite output limit', () => withStoreDir(async dir => {
  const testPlatform = { ...platform, fs: { ...platform.fs, home: async () => dir } };
  const store = await openStore(testPlatform, { dir });
  const chats = createConversationService(testPlatform, store);
  const workspace = createWorkspaceFiles(testPlatform, store);
  const chat = must(await store.createConversation(), 'chat');
  const db = createSqlite(testPlatform, `${dir}/stasiunai.db`);
  const size = 4 * 1024 * 1024 + 1024;
  await db.transaction(`
    INSERT INTO messages (id, conversation_id, role, created_at, text) VALUES
      ('late', :id, 'assistant', 3, printf('%.*c"', :size - 1, '!')),
      ('first-tie', :id, 'user', 2, printf('%.*ca', :size - 1, '!')),
      ('second-tie', :id, 'assistant', 2, printf('%.*cb', :size - 1, '!')),
      ('early', :id, 'user', 1, printf('%.*cc', :size - 1, '!'));
    INSERT INTO messages_fts (rowid, text) SELECT rowid, text FROM messages WHERE conversation_id = :id;
  `, { id: chat.id, size });

  const history = must(await chats.open(chat.id), 'history').messages;
  expect(history.map(message => [message.id, message.text.length, message.text.at(-1)])).toEqual([
    ['early', size, 'c'],
    ['first-tie', size, 'a'],
    ['second-tie', size, 'b'],
    ['late', size, '"'],
  ]);

  await workspace.beforeDelete(chat.id);
  expect(await chats.delete(chat.id)).toBe(true);
  expect(await chats.open(chat.id)).toBeNull();
  expect(await store.listMessages(chat.id)).toEqual([]);
  expect(await db.query('SELECT count(*) AS count FROM messages_fts;')).toEqual([{ count: 0 }]);
}), 60_000);

test('finalizes answer and status without waiting for a slow or failing Git diff', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const releaseGit = Promise.withResolvers<void>();
  const gitPlatform: Platform = {
    ...platform,
    proc: {
      ...platform.proc,
      async run(cmd, args, opts) {
        if (cmd === '/usr/bin/git') {
          await releaseGit.promise;
          return { stdout: '', stderr: 'git timeout', code: null, signal: 'SIGKILL', truncated: false };
        }
        return platform.proc.run(cmd, args, opts);
      },
    },
  };
  const chats = createConversationService(gitPlatform, store);
  const chat = must(await chats.create(), 'chat');
  const turn = await chats.beginTurn({ conversationId: chat.id, agent: 'codex', prompt: 'Ubah file', cwd: dir });
  chats.recordEvent(turn, {
    type: 'step', kind: 'file', key: 'edit-1', state: 'done', title: 'Edit', detail: 'a.js',
    info: { op: 'edit', path: `${dir}/a.js`, files: [{ path: `${dir}/a.js`, op: 'edit' }] },
  });
  chats.recordEvent(turn, { type: 'text', delta: 'Selesai diubah' });
  await chats.recordEvent(turn, { type: 'done', status: 'success' });

  // Saved immediately even though Git has not resolved yet.
  expect(await store.getMessage(turn.assistantMessageId)).toMatchObject({
    text: 'Selesai diubah',
    status: 'done',
  });
  releaseGit.resolve();
}));
