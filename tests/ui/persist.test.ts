import { expect, test } from 'bun:test';
import { createConversationService } from '../../src/core/conversations.js';
import { openStore } from '../../src/core/store/repo.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createDebouncer } from '../../src/ui/debounce.js';
import { createPersistence, type PersistenceDeps } from '../../src/ui/persist.js';
import { mapStoredConversation, mapStoredMessage } from '../../src/ui/stored-chat.js';
import type { AgentEvent } from '../../src/core/types.js';
import type { ProjectView } from '../../src/core/projects.js';
import type { ConversationRecord } from '../../src/core/store/records.js';
import { requireLast } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { chatMessage, partial, storedRow } from './partial-fixtures.js';

type Repo = Awaited<ReturnType<NonNullable<PersistenceDeps['openStoreImpl']>>>;
type ChatService = ReturnType<NonNullable<PersistenceDeps['createChats']>>;
type ProjectService = ReturnType<NonNullable<PersistenceDeps['createProjects']>>;
type ResolvedDefaults = Awaited<ReturnType<ProjectService['resolveDefaults']>>;

test('mapStoredMessage converts user and assistant DB rows to ChatMessage', () => {
  const user = mapStoredMessage(storedRow({
    id: 'm1', role: 'user', text: 'Halo agen', createdAt: 1000,
  }));
  expect(user).toEqual({
    id: 'm1', role: 'user', createdAt: 1000, text: 'Halo agen',
  });

  const assistant = mapStoredMessage(storedRow({
    id: 'm2',
    role: 'assistant',
    agent: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    text: 'Selesai.',
    steps: [{ id: 's1', kind: 'command', title: 'bun test', detail: 'ok', state: 'done' }],
    usage: { inputTokens: 120, outputTokens: 45 },
    status: 'done',
    createdAt: 2000,
  }));
  expect(assistant).toEqual({
    id: 'm2',
    role: 'assistant',
    createdAt: 2000,
    text: 'Selesai.',
    agent: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    steps: [{ id: 's1', kind: 'command', title: 'bun test', detail: 'ok', state: 'done' }],
    usage: { inputTokens: 120, outputTokens: 45 },
    status: 'done',
    error: null,
  });

  const failed = mapStoredMessage(storedRow({
    id: 'm3', role: 'assistant', agent: 'claude', status: 'error', createdAt: 3000,
  }));
  expect(failed.status).toBe('error');
  expect(failed.error?.message).toBeTruthy();
});

test('mapStoredConversation preserves running in-memory conversation state', () => {
  const store = createStore();
  const existing = store.getActiveConversation();
  existing.id = 'c-live';
  existing.running = true;
  existing.messages.push({ id: 'm1', role: 'user', createdAt: 1, text: 'halo' });

  const updated = mapStoredConversation(partial<ConversationRecord>({
    id: 'c-live', title: 'Judul baru', pinned: true, archived: false, projectId: 'p1', updatedAt: 5000,
  }), existing);

  expect(updated).toBe(existing);
  expect(updated.title).toBe('Judul baru');
  expect(updated.pinned).toBe(true);
  expect(updated.projectId).toBe('p1');
  expect(updated.running).toBe(true);
  expect(updated.messages).toHaveLength(1);
});

test('turns with persistent chats service calls create, beginTurn, and recordEvent', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.agy = [{ id: 'gemini-4-neon-medium', label: 'Neon', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  Object.assign(conv, {
    projectId: 'proj-1',
    activeAgent: 'agy',
    activeModel: 'gemini-4-neon-medium',
    activeEffort: 'medium',
    activePermission: 'read-only',
    cwd: '/tmp/proj',
    remote: true,
  });

  const calls: {
    create: unknown[];
    beginTurn: unknown[];
    events: { turnId: string; event: AgentEvent }[];
  } = { create: [], beginTurn: [], events: [] };
  const fakeChats = partial<ChatService>({
    async create(input) {
      calls.create.push(input);
      return partial<ConversationRecord>({ id: 'db-conv-1', ...input });
    },
    async beginTurn(input) {
      calls.beginTurn.push(input);
      return { ...input, assistantMessageId: 'ast-db-1' } as Awaited<ReturnType<ChatService['beginTurn']>>;
    },
    recordEvent(turn, event) {
      calls.events.push({ turnId: turn.assistantMessageId, event });
      return Promise.resolve();
    },
  });

  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    getChats: () => fakeChats,
    scheduleFrame: queueMicrotask,
    async *startTurn(): AsyncGenerator<AgentEvent> {
      yield { type: 'session', sessionId: 'agy-sess-1' };
      yield { type: 'text', delta: 'Halo ' };
      yield { type: 'text', delta: 'dunia' };
      yield { type: 'usage', inputTokens: 10, outputTokens: 5 };
      yield { type: 'done', status: 'success' };
    },
  });

  expect(turns.send('Tolong cek proyek ini')).toBe(true);
  await new Promise<void>((resolve) => {
    const off = store.subscribe(() => {
      if (!conv.running) {
        off();
        resolve();
      }
    });
  });

  expect(conv.id).toBe('db-conv-1');
  expect(store.state.activeConversationId).toBe('db-conv-1');
  expect(conv.persisted).toBe(true);
  expect(calls.create).toEqual([{ projectId: 'proj-1', title: 'Tolong cek proyek ini' }]);
  expect(calls.beginTurn).toEqual([{
    conversationId: 'db-conv-1',
    agent: 'agy',
    model: 'gemini-4-neon-medium',
    effort: 'medium',
    permission: 'read-only',
    cwd: '/tmp/proj',
    remote: true,
    managedArtifacts: true,
    prompt: 'Tolong cek proyek ini',
  }]);
  expect(calls.events.map((e) => e.event.type)).toEqual(['session', 'text', 'text', 'usage', 'meta', 'done']);
  const last = requireLast(conv.messages, 'assistant message');
  expect(last.text).toBe('Halo dunia');
  expect(last.notes).toBeUndefined();
});

test('turns continue chatting and attach a small note when persistence fails', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  conv.activeModel = 'sonnet';

  const failingChats = partial<ChatService>({
    async create() { throw new Error('disk full'); },
    async beginTurn() { throw new Error('disk full'); },
    recordEvent() { return Promise.reject(new Error('disk full')); },
  });

  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    getChats: () => failingChats,
    scheduleFrame: queueMicrotask,
    async *startTurn(): AsyncGenerator<AgentEvent> {
      yield { type: 'text', delta: 'Tetap menjawab' };
      yield { type: 'done', status: 'success' };
    },
  });

  expect(turns.send('Tes gagal simpan')).toBe(true);
  await new Promise<void>((resolve) => {
    const off = store.subscribe(() => {
      if (!conv.running) {
        off();
        resolve();
      }
    });
  });

  const reply = requireLast(conv.messages, 'assistant reply');
  expect(reply.status).toBe('done');
  expect(reply.text).toBe('Tetap menjawab');
  expect(reply.notes).toEqual(['Gagal menyimpan']);
});

test('createDebouncer delays and collapses rapid search queries', async () => {
  const seen: string[] = [];
  const debouncer = createDebouncer((q: string) => seen.push(q), 40);
  debouncer.run('a');
  debouncer.run('ab');
  debouncer.run('abc');
  expect(seen).toEqual([]);
  await Bun.sleep(70);
  expect(seen).toEqual(['abc']);

  debouncer.run('cancel-me');
  debouncer.cancel();
  await Bun.sleep(60);
  expect(seen).toEqual(['abc']);
});

test('persistence resolves project defaults for new chat and restores sessions on open', async () => {
  const store = createStore();
  const settings = new Map<string, unknown>([['defaults', { agent: 'claude', effort: 'low', permission: 'read-only', cwd: '~/work' }]]);
  const projectRow: ProjectView = {
    id: 'p1', name: 'Stasiun', path: '/Users/dev/stasiun', remote: true, archived: false,
    defaultAgent: 'agy', defaultModel: 'gemini-4-neon-high', defaultEffort: 'high',
    // Legacy stored value "full" is preserved here to verify normalization to Auto.
    permission: 'full' as ProjectView['permission'],
    worktreePolicy: 'ask', worktreeCarryChanges: false, setupCommand: null,
    createdAt: 1, updatedAt: 1,
  };
  const storedConv = partial<ConversationRecord>({
    id: 'c1', projectId: 'p1', title: 'Riwayat lama', pinned: true, archived: false, createdAt: 10, updatedAt: 20,
  });

  const fakeRepo = partial<Repo>({
    async getSetting(key: string, fallback: unknown = null) { return settings.has(key) ? settings.get(key) : fallback; },
    async setSetting(key: string, value: unknown) { settings.set(key, value); },
  });
  const fakeChats = partial<ChatService>({
    async list() { return [storedConv]; },
    async open(id: string) {
      if (id !== 'c1') return null;
      return partial<Awaited<ReturnType<ChatService['open']>>>({
        conversation: storedConv,
        messages: [
          { id: 'u1', role: 'user', text: 'Halo', createdAt: 11 },
          { id: 'a1', role: 'assistant', agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', text: 'Hai', steps: [], usage: null, status: 'done', createdAt: 12 },
        ],
        sessions: { codex: 'thread-999' },
      });
    },
    async rename() { return null; },
    async pin() { return null; },
    async archive() { return storedConv; },
  });
  const fakeProjects = partial<ProjectService>({
    async list() { return [projectRow]; },
    async resolveDefaults(projectId) {
      const global = settings.get('defaults') as Partial<ResolvedDefaults> | undefined;
      const project = projectId === 'p1' ? projectRow : null;
      return {
        agent: project?.defaultAgent ?? global?.agent ?? 'claude',
        model: (project?.defaultModel ?? global?.model ?? null) as ResolvedDefaults['model'],
        effort: project?.defaultEffort ?? global?.effort ?? 'medium',
        permission: project?.permission ?? global?.permission ?? 'edit',
        cwd: project?.path ?? global?.cwd ?? '~',
        remote: project?.remote ?? global?.remote ?? false,
      };
    },
  });

  const persistence = createPersistence({
    store,
    openStoreImpl: async () => fakeRepo,
    createChats: () => fakeChats,
    createProjects: () => fakeProjects,
  });

  await persistence.init(makePartialPlatform({ kind: 'bridge' }));
  expect(store.state.storageReady).toBe(true);
  expect(store.state.projects).toHaveLength(1);
  // Untouched initial draft receives global defaults
  expect(store.getActiveConversation().cwd).toBe('~/work');
  expect(store.getActiveConversation().activePermission).toBe('read-only');

  // Opening a stored conversation maps messages and restores sessions
  await persistence.openConversation('c1');
  const opened = store.getActiveConversation();
  expect(opened.id).toBe('c1');
  expect(opened.messages).toHaveLength(2);
  expect(opened.sessions).toEqual({ codex: 'thread-999' });
  expect(opened.activeAgent).toBe('codex');
  expect(opened.cwd).toBe('/Users/dev/stasiun');

  // New chat inside project p1 resolves project defaults
  const projChat = await persistence.createNewChat('p1');
  if (!projChat) throw new Error('Expected project chat');
  expect(projChat.projectId).toBe('p1');
  expect(projChat.activeAgent).toBe('agy');
  expect(projChat.activeModel).toBe('gemini-4-neon-high');
  expect(projChat.activeEffort).toBe('high');
  // The project still stores the retired "full" value; the chat resolves it to Auto.
  expect(projChat.activePermission).toBe('edit');
  expect(projChat.cwd).toBe('/Users/dev/stasiun');
  expect(projChat.remote).toBe(true);

  // Saving global defaults updates setting and state
  await persistence.saveGlobalDefaults({ agent: 'codex', effort: 'high', permission: 'edit', cwd: '~/dev' });
  expect(settings.get('defaults')).toEqual({ agent: 'codex', effort: 'high', permission: 'edit', cwd: '~/dev' });
});

test('persistence failure sets storageError banner and keeps in-memory mode', async () => {
  const store = createStore();
  let attempts = 0;
  const persistence = createPersistence({
    store,
    openStoreImpl: async () => {
      if (++attempts <= 4) throw new Error('sqlite unavailable');
      return partial<Repo>({ getSetting: async () => null });
    },
    createChats: () => partial<ChatService>({ list: async () => [] }),
    createProjects: () => partial<ProjectService>({
      list: async () => [],
      resolveDefaults: async () => ({
        agent: 'claude',
        // src gap: resolveDefaults declares model as string | undefined while fakes return null.
        model: null as unknown as ResolvedDefaults['model'],
        effort: 'medium',
        permission: 'edit',
        cwd: '~',
        remote: false,
      }),
    }),
  });

  await persistence.init(makePartialPlatform({ kind: 'bridge' }));
  expect(store.state.storageReady).toBe(false);
  expect(store.state.storageError).toContain('Penyimpanan riwayat tidak tersedia');
  expect(persistence.getChatsService()).toBeNull();
  expect(attempts).toBe(3);
  const draft = store.getActiveConversation();
  draft.messages.push(chatMessage({ id: 'local', role: 'user', text: 'Disimpan di memori' }));
  const retry = persistence.init(makePartialPlatform({ kind: 'bridge' }));
  expect(persistence.init(makePartialPlatform({ kind: 'bridge' }))).toBe(retry);
  await retry;
  expect(store.state.storageReady).toBe(true);
  expect(attempts).toBe(5);
  expect(store.state.storageError).toBe('');
  expect(store.getActiveConversation()).toBe(draft);
  expect(draft.messages).toHaveLength(1);
});

for (const failure of ['checkpoint', 'final', 'begin', 'queued begin', 'create'] as const) {
  test(`retry saving after disk full during ${failure} preserves one turn and one step`, () => withStoreDir(async dir => {
    const platform = createNodePlatform();
    const repo = await openStore(platform, { dir });
    let full = true;
    const diskFull = () => Object.assign(new Error('database or disk is full'), { code: 'ENOSPC' });
    const chats = createConversationService(platform, {
      ...repo,
      async createConversation(...args) {
        const row = await repo.createConversation(...args);
        // A failure reported after persistence must reuse the same chat ID.
        if (failure === 'create' && full) throw diskFull();
        return row;
      },
      async insertTurn(...args) {
        if (failure === 'queued begin' && full) throw diskFull();
        const row = await repo.insertTurn(...args);
        // Simulate losing the response after an otherwise successful transaction.
        if (failure === 'begin' && full) throw diskFull();
        return row;
      },
      async saveTurn(...args) {
        if ((failure === 'checkpoint' || (failure === 'final' && args[1].status === 'done')) && full) throw diskFull();
        return repo.saveTurn(...args);
      },
    });
    const store = createStore();
    store.state.platformMode = 'bridge';
    store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
    const conv = store.getActiveConversation();
    conv.activeModel = 'sonnet';
    let queueId: string | undefined;
    if (failure === 'queued begin') {
      const row = await repo.createConversation();
      if (!row) throw new Error('Could not create the queued chat.');
      conv.id = row.id;
      conv.persisted = true;
      const { item } = await repo.enqueueTurn({ conversationId: conv.id, agent: 'claude', cwd: dir, prompt: 'Tolong cek' });
      queueId = item.id;
    }
    const finish = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const turns = createChatTurns({
      store,
      getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
      getChats: () => chats,
      scheduleFrame: queueMicrotask,
      onTurnSettled: () => settled.resolve(),
      async *startTurn() {
        yield { type: 'text', delta: 'Paruh ' };
        yield { type: 'step', kind: 'command', key: 'cmd', title: 'ls', detail: '', state: 'running' };
        await finish.promise;
        yield { type: 'step', kind: 'command', key: 'cmd', title: 'ls', detail: '', state: 'done' };
        yield { type: 'text', delta: 'kedua' };
        yield { type: 'done', status: 'success' };
      },
    });
    store.subscribe(() => { if (turns.saveRetries.status().full) failed.resolve(); });
    expect(turns.send('Tolong cek', undefined, undefined, conv, { queueId })).toBe(true);
    if (failure === 'final') finish.resolve();
    await failed.promise;
    expect(turns.saveRetries.status()).toMatchObject({ pending: true, full: true });
    expect(conv.messages.at(-1)?.savePending).toBe(true);
    if (failure === 'checkpoint') {
      full = false;
      await turns.saveRetries.retry();
      expect(turns.saveRetries.status().pending).toBe(false);
      const [, reply] = await repo.listMessages(conv.id);
      expect(reply).toMatchObject({ text: 'Paruh ', status: 'streaming' });
    }
    finish.resolve();
    await settled.promise;
    full = false;
    await Promise.all([turns.saveRetries.retry(), turns.saveRetries.retry()]);
    await turns.saveRetries.retry();
    expect(turns.saveRetries.status()).toMatchObject({ pending: false, full: false });
    expect(conv.messages.at(-1)?.savePending).toBeUndefined();
    expect(await repo.listConversations()).toHaveLength(1);
    const messages = await repo.listMessages(conv.id);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: 'user', text: 'Tolong cek' });
    expect(messages[1]).toMatchObject({ role: 'assistant', text: 'Paruh kedua', status: 'done' });
    expect(messages[1].steps).toMatchObject([{ title: 'ls', state: 'done' }]);
    if (queueId) expect(await repo.getQueued(queueId)).toMatchObject({ status: 'done', assistantMessageId: messages[1].id });
  }), 10_000);
}

test('evicts by last visit and reloads SQLite messages on the same conversation', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  const repo = await openStore(platform, { dir });
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const row = await repo.createConversation();
    if (!row) throw new Error('Missing chat');
    ids.push(row.id);
    await repo.addMessage({ conversationId: row.id, role: 'user', text: String(i) });
  }
  const store = createStore();
  const persistence = createPersistence({ store, openStoreImpl: async () => repo });
  await persistence.init(makePartialPlatform({ kind: 'bridge' }));
  for (const id of ids.slice(0, 5)) await persistence.openConversation(id);
  const oldest = store.state.conversations.find(c => c.id === ids[1])!;
  oldest.activeAgent = 'agy';
  await persistence.openConversation(ids[0]);
  await persistence.openConversation(ids[5]);
  expect(store.getActiveConversation().messages[0].text).toBe('5');
  expect(oldest.loaded).toBe(false);
  expect(oldest.messages).toHaveLength(0);
  expect(store.state.conversations.filter(c => c.messages.length)).toHaveLength(5);
  await repo.addMessage({ conversationId: oldest.id, role: 'user', text: 'from SQLite' });
  await persistence.openConversation(oldest.id);
  expect(store.getActiveConversation()).toBe(oldest);
  expect(oldest.activeAgent).toBe('agy');
  expect(oldest.messages.map(m => m.text)).toEqual(['1', 'from SQLite']);
}), 20000);

for (const reason of ['running', 'queue', 'background', 'approval', 'blocked', 'network', 'localHistory', 'retry', 'unsaved']) {
  test('keeps old messages protected by ' + reason, () => {
    const store = createStore();
    const chat = store.getActiveConversation();
    createPersistence({ store, hasQueuedWork: id => reason === 'queue' && id === chat.id });
    store.state.storageReady = true;
    chat.persisted = reason !== 'unsaved';
    chat.running = reason === 'running';
    chat.localHistory = reason === 'localHistory';
    chat.messages.push({ id: 'a', role: 'assistant', createdAt: 0, text: 'keep',
      approvals: reason === 'approval' ? [{ id: 'p', tool: 'cmd', write: true }] : [],
      ...(reason === 'blocked' ? { blocked: { state: 'blocked', tool: 'Plan', path: '', folder: '/tmp', permission: 'read-only',
        source: 'preset', agent: 'claude', write: false, message: 'Perlu izin', actions: ['change-permission'] } } : {}),
      ...(reason === 'network' ? { networkIssue: { canRetry: true } } : {}),
      savePending: reason === 'retry' });
    if (reason === 'background') store.backgroundWork.start({ owner: {}, conversationId: chat.id,
      cwd: '/tmp', event: { key: 'k', background: true } });
    store.notify();
    for (let i = 0; i < 6; i++) store.addConversation();
    expect(chat.loaded).toBe(true);
    expect(chat.messages[0]?.text).toBe('keep');
    if (reason === 'retry') {
      delete chat.messages[0].savePending;
      store.notify();
      expect(chat.loaded).toBe(false);
    }
  });
}
