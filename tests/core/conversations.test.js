import { expect, test } from 'bun:test';
import { createConversationService } from '../../src/core/conversations.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import * as agy from '../../src/core/agents/agy.js';
import { openStore } from '../../src/core/store/repo.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';

const platform = createNodePlatform();

test('the final save retries when the hidden window becomes visible', async () => {
  const previousDocument = globalThis.document;
  const document = Object.assign(new EventTarget(), { hidden: true });
  globalThis.document = document;
  let attempts = 0;
  const failed = Promise.withResolvers();
  const saved = [];
  const chats = createConversationService(platform, {
    insertTurn: async () => ({ assistantMessageId: 'answer' }),
    async saveTurn(_turn, output) {
      if (++attempts === 1) {
        failed.resolve();
        throw Object.assign(new Error('Window hidden'), { code: 'ENOTSUP' });
      }
      saved.push(output);
    },
  });
  try {
    const turn = await chats.beginTurn({ conversationId: 'chat', agent: 'claude', cwd: '/', prompt: 'Uji' });
    chats.recordEvent(turn, { type: 'text', delta: 'Jawaban' });
    const finished = chats.recordEvent(turn, { type: 'done', status: 'success' });
    await failed.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(attempts).toBe(1);
    document.hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await finished;
    expect(attempts).toBe(2);
    expect(saved).toMatchObject([{ text: 'Jawaban', status: 'done' }]);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test('all adapters retain bounded tool output and step identity from streaming to reopened history', () => withStoreDir(async dir => {
  const output = 'hasil panjang '.repeat(2_000);
  const encoded = 'QXNk'.repeat(300);
  const claudeRecord = (type, block) => ({ type, message: { content: [block] } });
  const codexRecord = (stage, aggregated_output) => ({
    type: `item.${stage}`, item: { type: 'command_execution', id: 'tool', command: 'ls', aggregated_output },
  });
  const agyRecord = (state, toolOutput) => ({
    event: 'step_update', step_update: { step_type: 'tool', step_index: 1, state,
      tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: toolOutput } },
  });
  const cases = [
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
  const checkpoints = new Map();
  let claudeCheckpointFailed = false;
  let codexFinalResultLost = false;
  const chats = createConversationService(platform, {
    ...store,
    async saveTurn(...args) {
      if (args[0].agent === 'claude' && !claudeCheckpointFailed) {
        claudeCheckpointFailed = true;
        throw new Error('SQLite temporarily unavailable');
      }
      await store.saveTurn(...args);
      if (args[0].agent === 'codex' && args[1].status === 'done' && !codexFinalResultLost) {
        codexFinalResultLost = true;
        throw new Error('SQLite response lost after commit');
      }
      if (args[1].status === 'streaming') checkpoints.get(args[0].agent).resolve();
    },
  });
  await Promise.all(cases.map(async ([agent, adapter, started, completed]) => {
    const checkpoint = Promise.withResolvers();
    checkpoints.set(agent, checkpoint);
    const state = {};
    const chat = await chats.create();
    const turn = await chats.beginTurn({ conversationId: chat.id, agent, cwd: dir, prompt: 'Uji' });
    for (const event of adapter.parseLine(JSON.stringify(started), state)) chats.recordEvent(turn, event);
    await checkpoint.promise;
    const before = (await store.getMessage(turn.assistantMessageId)).steps;
    expect(before).toHaveLength(1);
    expect(before[0].state).toBe('running');
    for (const event of adapter.parseLine(JSON.stringify(completed), state)) chats.recordEvent(turn, event);
    chats.recordEvent(turn, { type: 'text', delta: 'Jawaban akhir' });
    await chats.recordEvent(turn, { type: 'done', status: 'success' });
    const history = mapStoredMessage((await chats.open(chat.id)).messages.at(-1));
    expect(history.text).toBe('Jawaban akhir');
    expect(history.steps).toHaveLength(1);
    expect(history.steps[0]).toMatchObject({ id: before[0].id, state: 'done' });
    expect(history.steps[0].detail.length).toBeLessThanOrEqual(16_384);
    expect(history.steps[0].detail.endsWith('(keluaran dipotong)')).toBe(true);
    if (agent === 'claude') {
      expect(history.steps[0].detail).toContain('[payload disembunyikan]');
      expect(history.steps[0].detail).not.toContain(encoded);
      expect(history.steps[0].detail).not.toContain('QUJDRA==');
    }
  }));
}), 15_000);

test('a late task update is persisted in its original reply after the main turn closes', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const chat = await chats.create();
  const turn = await chats.beginTurn({ conversationId: chat.id, cwd: dir, agent: 'claude', prompt: 'Uji' });
  const background = { type: 'step', kind: 'tool', title: 'Subagen', detail: '', key: 'agent-1', background: true, state: 'running' };
  chats.recordEvent(turn, { ...background, title: 'Agent', background: false });
  chats.recordEvent(turn, background);
  chats.recordEvent(turn, { type: 'text', delta: 'Jawaban utama' });
  await chats.recordEvent(turn, { type: 'done', status: 'success' });
  const running = await store.getMessage(turn.assistantMessageId);
  expect(running.steps).toMatchObject([{ title: 'Subagen', background: true, state: 'running' }]);
  await chats.recordEvent(turn, { ...background, state: 'done', detail: 'Hasil subtugas' });
  await Promise.all([
    chats.recordEvent(turn, { type: 'text', delta: '\nHasil' }),
    chats.recordEvent(turn, { type: 'text', delta: ' lanjutan' }),
  ]);
  const read = { type: 'step', kind: 'file', title: 'Baca', detail: '', key: 'read-1', state: 'running' };
  chats.recordEvent(turn, read);
  await chats.recordEvent(turn, { ...read, state: 'done' });
  const reopened = await createConversationService(platform, await openStore(platform, { dir })).open(chat.id);
  expect(reopened.messages[1]).toMatchObject({ text: 'Jawaban utama\nHasil lanjutan', status: 'done', steps: [
    { id: running.steps[0].id, background: true, state: 'done', detail: 'Hasil subtugas' },
    { title: 'Baca', state: 'done' },
  ] });
}));

test('persists fake agent turns, then resumes A after switching A → B → A', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const requests = [];
  const fake = createFakePlatform({
    delay: 0, chunkSize: 4096,
    scenario(request) {
      requests.push(request);
      return request.agent === 'codex' ? 'read' : undefined;
    },
  });
  const chat = await chats.create();
  const prompt = '😺'.repeat(59) + 'AB';

  async function run(agent, adapter, prompt) {
    const turn = await chats.beginTurn({
      conversationId: chat.id, agent, prompt, cwd: dir, permission: 'edit',
    });
    expect(await store.getMessage(turn.userMessageId)).toMatchObject({ role: 'user', text: prompt });
    expect(await store.getMessage(turn.assistantMessageId)).toMatchObject({ agent, status: 'streaming', text: '' });
    for await (const event of adapter.run(fake, turn)) await chats.recordEvent(turn, event);
    return turn;
  }

  const first = await run('claude', claude, prompt);
  const second = await run('codex', codex, 'Baca file');
  const third = await run('claude', claude, 'Lanjutkan');
  expect([first.sessionId, second.sessionId]).toEqual([undefined, undefined]);
  expect(requests.map(({ agent, resume }) => [agent, resume])).toEqual([
    ['claude', false], ['codex', false], ['claude', true],
  ]);
  expect(requests[2].args).toContain(third.sessionId);

  const reopened = createConversationService(platform, await openStore(platform, { dir }));
  const { conversation, messages, sessions } = await reopened.open(chat.id);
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

test('writes batches during streaming and flushes the final snapshot after a pending write', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const batchStarted = Promise.withResolvers();
  const releaseBatch = Promise.withResolvers();
  let writes = 0;
  const stepChanges = [];
  const chats = createConversationService(platform, {
    ...store,
    async saveTurn(...args) {
      stepChanges.push(args[3]);
      if (++writes === 1) {
        await store.saveTurn(...args);
        batchStarted.resolve();
        await releaseBatch.promise;
      } else await store.saveTurn(...args);
    },
  });
  const chat = await chats.create({ title: 'Judul pilihan' });
  const turn = await chats.beginTurn({ conversationId: chat.id, agent: 'claude', prompt: 'Halo', cwd: dir });
  chats.recordEvent(turn, { type: 'session', sessionId: 'session-a' });
  for (let index = 0; index < 60; index++) chats.recordEvent(turn, { type: 'text', delta: 'a' });
  chats.recordEvent(turn, { type: 'step', kind: 'tool', title: 'Baca', detail: 'File', state: 'running' });
  chats.recordEvent(turn, { type: 'step', kind: 'tool', title: 'Periksa', detail: 'Ringkas', state: 'done' });
  expect(writes).toBe(0);
  await batchStarted.promise;
  try {
    const partial = await chats.open(chat.id);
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
    expect(Object.keys(stepChanges[1])).toEqual(['0']);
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
  const chat = await chats.create();
  for (const status of ['error', 'stopped']) {
    const turn = await chats.beginTurn({ conversationId: chat.id, agent: 'claude', prompt: status, cwd: dir });
    chats.recordEvent(turn, { type: 'text', delta: 'Sebagian' });
    chats.recordEvent(turn, { type: 'error', code: 'TEST', message: 'Gagal' });
    await chats.recordEvent(turn, { type: 'done', status: status === 'error' ? 'success' : 'stopped' });
    expect(await store.getMessage(turn.assistantMessageId)).toMatchObject({ text: 'Sebagian', status });
  }
  const { conversation, messages } = await chats.open(chat.id);
  expect(conversation.title).toBe('error');
  await store.deleteMessage(messages[0].id);
  expect((await chats.list({ query: 'error' })).map(row => row.id)).toEqual([chat.id]);
}));

test('sorts pinned chats by their original activity and removes by archiving', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const older = await store.createConversation({ title: 'Rapat awal', createdAt: 1 });
  const newer = await store.createConversation({ title: 'Rapat berikut', createdAt: 2 });
  const latest = await store.createConversation({ title: 'Rapat terakhir', createdAt: 3 });
  await chats.pin(newer.id);
  expect((await chats.pin(older.id)).updatedAt).toBe(1);
  expect((await chats.list({ query: 'rapat' })).map(row => row.id)).toEqual([newer.id, older.id, latest.id]);
  expect((await chats.pin(older.id, false)).updatedAt).toBe(1);
  expect((await chats.list()).map(row => row.id)).toEqual([newer.id, latest.id, older.id]);
  expect(await chats.remove(newer.id)).toMatchObject({ archived: true, updatedAt: 2 });
  expect((await chats.open(newer.id)).conversation.archived).toBe(true);
  expect((await chats.list({ archived: true, query: 'rapat' })).map(row => row.id)).toEqual([newer.id]);
  expect((await chats.archive(newer.id, false)).updatedAt).toBe(2);
  expect((await chats.rename(older.id, 'Pencatatan')).title).toBe('Pencatatan');
  expect((await chats.list({ query: 'pencatatan' })).map(row => row.id)).toEqual([older.id]);
}));

test('delete permanently removes a chat with its messages from storage and search', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const chats = createConversationService(platform, store);
  const chat = await store.createConversation({ title: 'Hapus saya', createdAt: 1 });
  const keep = await store.createConversation({ title: 'Tetap ada', createdAt: 2 });
  await store.addMessage({ conversationId: chat.id, role: 'user', text: 'pesan rahasia', createdAt: 3 });
  expect((await chats.list({ query: 'rahasia' })).map(row => row.id)).toEqual([chat.id]);
  expect(await chats.delete(chat.id)).toBe(true);
  expect(await chats.delete(chat.id)).toBe(false);
  expect(await chats.open(chat.id)).toBeNull();
  expect(await chats.list({ query: 'rahasia' })).toEqual([]);
  expect((await chats.list({ archived: null })).map(row => row.id)).toEqual([keep.id]);
}));

test('finalizes answer and status without waiting for a slow or failing Git diff', () => withStoreDir(async dir => {
  const store = await openStore(platform, { dir });
  const releaseGit = Promise.withResolvers();
  const gitPlatform = {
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
  const chat = await chats.create();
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
