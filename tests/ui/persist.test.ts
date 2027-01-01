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
    id: 'p1', name: 'Stasiun', path: '/Users/dev/stasiun', pinned: false, archived: false,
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
    async listFolders() { return []; },
    async resolveDefaults(projectId) {
      const global = settings.get('defaults') as Partial<ResolvedDefaults> | undefined;
      const project = projectId === 'p1' ? projectRow : null;
      return {
        agent: project?.defaultAgent ?? global?.agent ?? 'claude',
        model: (project?.defaultModel ?? global?.model ?? null) as ResolvedDefaults['model'],
        effort: project?.defaultEffort ?? global?.effort ?? 'medium',
        permission: project?.permission ?? global?.permission ?? 'edit',
        cwd: project?.path ?? global?.cwd ?? '~',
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
  // Free chat inherits the model settings without opening the global working folder.
  const draft = store.getActiveConversation();
  expect(draft.cwd).toBe(`~/.stasiunai/artifacts/${draft.freeChatId}/output`);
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

test('editing a project folder changes the default and preserves existing chats and worktree sessions', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  platform.fs.home = async () => dir;
  const before = `${dir}/before`;
  const after = `${dir}/after`;
  await Promise.all([platform.fs.mkdirp(before), platform.fs.mkdirp(after)]);
  const repo = await openStore(platform, { dir });
  const project = await repo.createProject({ name: 'Proyek', path: before });
  if (!project) throw new Error('Expected project');
  const chat = await repo.createConversation({ projectId: project.id, title: 'Chat', gitBaseHead: 'old-base' });
  const worktreeChat = await repo.createConversation({ projectId: project.id, title: 'Worktree' });
  if (!chat || !worktreeChat) throw new Error('Expected conversations');
  await repo.updateConversation(worktreeChat.id, { worktreePath: `${dir}/worktree`, worktreeBase: 'base', worktreeRepo: before });
  await repo.saveAgentSession({ conversationId: chat.id, agent: 'codex', sessionId: 'project-session' });
  await repo.saveAgentSession({ conversationId: worktreeChat.id, agent: 'codex', sessionId: 'worktree-session' });

  const bridge = makePartialPlatform({ ...platform, kind: 'bridge' });
  const store = createStore();
  const persistence = createPersistence({ store, openStoreImpl: async () => repo });
  await persistence.init(bridge);
  const draft = store.addConversation({ projectId: project.id, cwd: before, chatBaseHead: 'draft-base' });
  await persistence.openConversation(worktreeChat.id);
  const liveWorktree = store.getActiveConversation();
  await persistence.openConversation(chat.id);
  const liveChat = store.getActiveConversation();
  const visibleFolders: string[] = [];
  store.subscribe(() => visibleFolders.push(store.getActiveConversation().cwd ?? ''));

  liveChat.running = true;
  await expect(persistence.updateProject(project.id, { path: after })).rejects.toThrow('Tunggu tugas chat proyek');
  expect((await repo.getProject(project.id))?.path).toBe(before);
  liveChat.running = false;
  await persistence.updateProject(project.id, { path: before, name: 'Nama baru' });
  expect(liveChat.sessions).toEqual({ codex: 'project-session' });

  await persistence.updateProject(project.id, { path: after });
  expect(store.getActiveConversation()).toBe(liveChat);
  expect(draft).toMatchObject({ cwd: `${project.internalPath}/workspace`, additionalDirs: [after], chatBaseHead: null });
  expect(visibleFolders.at(-1)).toBe(`${project.internalPath}/workspace`);
  expect(liveChat).toMatchObject({ cwd: `${project.internalPath}/workspace`, additionalDirs: [before], chatBaseHead: 'old-base' });
  expect(liveChat.sessions).toEqual({ codex: 'project-session' });
  expect(liveWorktree).toMatchObject({ cwd: `${dir}/worktree`, sessions: { codex: 'worktree-session' } });
  expect((await repo.listLatestAgentSessions(chat.id)).map(row => row.sessionId)).toEqual(['project-session']);
  expect((await repo.getConversation(chat.id))?.gitBaseHead).toBe('old-base');
  expect((await repo.listLatestAgentSessions(worktreeChat.id)).map(row => row.sessionId)).toEqual(['worktree-session']);
  const newChat = await repo.createConversation({ projectId: project.id });
  expect(await repo.getEffectiveChatLocations(newChat!.id)).toMatchObject([{ workingPath: after }]);

  const freshStore = createStore();
  const freshPersistence = createPersistence({ store: freshStore, openStoreImpl: async () => repo });
  await freshPersistence.init(bridge);
  await freshPersistence.openConversation(chat.id);
  expect(freshStore.getActiveConversation()).toMatchObject({ cwd: `${project.internalPath}/workspace`, additionalDirs: [before], chatBaseHead: 'old-base' });
  expect(freshStore.getActiveConversation().sessions).toEqual({ codex: 'project-session' });
}), 20_000);

test('moveConversation syncs folder, ends sessions when folder changes, and matches reload', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  platform.fs.home = async () => dir;
  const repo = await openStore(platform, { dir });
  const projA = await repo.createProject({ name: 'Alpha', path: '/proj/alpha' });
  const projASame = await repo.createProject({ name: 'Alpha Copy', path: '/proj/alpha' });
  const projB = await repo.createProject({ name: 'Beta', path: '/proj/beta' });
  if (!projA || !projASame || !projB) throw new Error('Expected projects');

  const conv = await repo.createConversation({ projectId: projA.id, title: 'Pindah' });
  if (!conv) throw new Error('Expected conversation');
  await repo.addMessage({ conversationId: conv.id, role: 'user', text: 'Pertanyaan' });
  await repo.addMessage({ conversationId: conv.id, role: 'assistant', text: 'Jawaban', agent: 'claude', status: 'done' });
  await repo.saveAgentSession({ conversationId: conv.id, agent: 'claude', sessionId: 'sess-claude' });
  await repo.saveAgentSession({ conversationId: conv.id, agent: 'codex', sessionId: 'sess-codex' });
  await repo.saveAgentSession({ conversationId: conv.id, agent: 'agy', sessionId: 'sess-agy' });

  const sessionMap = async (id: string) => Object.fromEntries(
    (await repo.listLatestAgentSessions(id)).map(row => [row.agent, row.sessionId]),
  );

  const store = createStore();
  const persistence = createPersistence({ store, openStoreImpl: async () => repo });
  await persistence.init(makePartialPlatform({ ...platform, kind: 'bridge' }));
  await persistence.openConversation(conv.id);

  // Sessions belong to the old project's settings, so even the same folder starts fresh.
  await persistence.moveConversation(conv.id, projASame.id);
  const movedSame = store.state.conversations.find(c => c.id === conv.id)!;
  expect(movedSame.projectId).toBe(projASame.id);
  expect(movedSame.cwd).toBe(`${projASame.internalPath}/workspace`);
  expect(movedSame.additionalDirs).toEqual(['/proj/alpha']);
  expect(movedSame.sessions).toEqual({});
  expect(await sessionMap(conv.id)).toEqual({});

  // Different folder updates cwd immediately, clears CLI sessions, keeps messages, and matches reload.
  await persistence.moveConversation(conv.id, projB.id);
  const movedDiff = store.state.conversations.find(c => c.id === conv.id)!;
  expect(movedDiff.projectId).toBe(projB.id);
  expect(movedDiff.cwd).toBe(`${projB.internalPath}/workspace`);
  expect(movedDiff.additionalDirs).toEqual(['/proj/beta']);
  expect(movedDiff.sessions).toEqual({});
  expect(movedDiff.messages.map(m => m.text)).toEqual(['Pertanyaan', 'Jawaban']);
  expect(await sessionMap(conv.id)).toEqual({});

  // Fresh store reload sees the exact same folder and sessions.
  const reloadedStore = createStore();
  const reloadedPersistence = createPersistence({ store: reloadedStore, openStoreImpl: async () => repo });
  await reloadedPersistence.init(makePartialPlatform({ ...platform, kind: 'bridge' }));
  await reloadedPersistence.openConversation(conv.id);
  const reloaded = reloadedStore.getActiveConversation();
  expect(reloaded.projectId).toBe(projB.id);
  expect(reloaded.cwd).toBe(`${projB.internalPath}/workspace`);
  expect(reloaded.additionalDirs).toEqual(['/proj/beta']);
  expect(reloaded.sessions).toEqual({});
  expect(reloaded.messages.map(m => m.text)).toEqual(['Pertanyaan', 'Jawaban']);
}), 20_000);

test('moveConversation keeps worktree chats in place, loads unloaded chats first, and blocks active work with reason', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  platform.fs.home = async () => dir;
  const repo = await openStore(platform, { dir });
  const projA = await repo.createProject({ name: 'Alpha', path: '/proj/alpha' });
  const projB = await repo.createProject({ name: 'Beta', path: '/proj/beta' });
  if (!projA || !projB) throw new Error('Expected projects');

  const wtConv = await repo.createConversation({ projectId: projA.id, title: 'Worktree' });
  const unloadedConv = await repo.createConversation({ projectId: projA.id, title: 'Belum dimuat' });
  const busyConv = await repo.createConversation({ projectId: projA.id, title: 'Sedang jalan' });
  if (!wtConv || !unloadedConv || !busyConv) throw new Error('Expected conversations');
  await repo.updateConversation(wtConv.id, {
    worktreePath: '/wt/chat', worktreeBase: 'main', worktreeRepo: '/proj/alpha',
  });

  await repo.saveAgentSession({ conversationId: wtConv.id, agent: 'claude', sessionId: 'wt-sess' });
  await repo.saveAgentSession({ conversationId: unloadedConv.id, agent: 'claude', sessionId: 'unloaded-sess' });
  await repo.saveAgentSession({ conversationId: busyConv.id, agent: 'claude', sessionId: 'busy-sess' });

  const sessionMap = async (id: string) => Object.fromEntries(
    (await repo.listLatestAgentSessions(id)).map(row => [row.agent, row.sessionId]),
  );

  const queuedIds = new Set<string>();
  const events: string[] = [];
  const origGet = repo.getConversation.bind(repo);
  const origMove = repo.moveChat.bind(repo);
  const wrappedRepo = {
    ...repo,
    async getConversation(id: string) {
      events.push(`load:${id}`);
      return origGet(id);
    },
    async moveChat(id: string, target: Parameters<typeof repo.moveChat>[1]) {
      events.push(`move:${id}`);
      return origMove(id, target);
    },
  };
  const store = createStore();
  const persistence = createPersistence({
    store,
    openStoreImpl: async () => wrappedRepo,
    hasQueuedWork: id => queuedIds.has(id),
  });
  await persistence.init(makePartialPlatform({ ...platform, kind: 'bridge' }));

  // Unloaded worktree chat loads first, then stays put until it is handed back.
  const liveWt = store.state.conversations.find(c => c.id === wtConv.id)!;
  expect(liveWt.loaded).toBe(false);
  events.length = 0;
  await persistence.moveConversation(wtConv.id, projB.id);
  expect(events.indexOf(`load:${wtConv.id}`)).toBeGreaterThanOrEqual(0);
  expect(events).not.toContain(`move:${wtConv.id}`);
  expect(store.state.historyError).toContain('/proj/alpha');
  expect(liveWt.projectId).toBe(projA.id);
  expect(liveWt.cwd).toBe('/wt/chat');
  expect(liveWt.worktree).toEqual({ path: '/wt/chat', base: 'main', repo: '/proj/alpha' });
  expect(liveWt.sessions).toEqual({ claude: 'wt-sess' });
  expect(await sessionMap(wtConv.id)).toEqual({ claude: 'wt-sess' });

  // Unloaded normal chat loads first, then updates folder and ends sessions.
  const liveUnloaded = store.state.conversations.find(c => c.id === unloadedConv.id)!;
  expect(liveUnloaded.loaded).toBe(false);
  events.length = 0;
  await persistence.moveConversation(unloadedConv.id, projB.id);
  expect(events.indexOf(`load:${unloadedConv.id}`)).toBeGreaterThanOrEqual(0);
  expect(events.indexOf(`load:${unloadedConv.id}`)).toBeLessThan(events.indexOf(`move:${unloadedConv.id}`));
  expect(liveUnloaded.projectId).toBe(projB.id);
  expect(liveUnloaded.cwd).toBe(`${projB.internalPath}/workspace`);
  expect(liveUnloaded.additionalDirs).toEqual(['/proj/beta']);
  expect(liveUnloaded.sessions).toEqual({});
  expect(await sessionMap(unloadedConv.id)).toEqual({});

  // Running, queued, and background work block moving to a different folder with a specific reason.
  const liveBusy = store.state.conversations.find(c => c.id === busyConv.id)!;
  const bgOwner = {};
  for (const mode of ['running', 'queued', 'background'] as const) {
    liveBusy.running = mode === 'running';
    queuedIds.clear();
    if (mode === 'queued') queuedIds.add(busyConv.id);
    if (mode === 'background') {
      store.backgroundWork.start({ owner: bgOwner, conversationId: busyConv.id, cwd: '/proj/alpha', event: { key: 'bg', background: true } });
    }
    await persistence.moveConversation(busyConv.id, projB.id);
    expect(liveBusy.projectId).toBe(projA.id);
    expect(liveBusy.cwd).toBe(`${projA.internalPath}/workspace`);
    expect(liveBusy.additionalDirs).toEqual(['/proj/alpha']);
    expect(liveBusy.sessions).toEqual({ claude: 'busy-sess' });
    expect(store.state.historyError).toContain('Tunggu tugas chat ini selesai');
    expect(store.state.historyError).not.toBe('Gagal mengubah percakapan. Coba lagi.');
    if (mode === 'background') store.backgroundWork.clearOwner(bgOwner);
  }
  liveBusy.running = false;
  queuedIds.clear();
}), 20_000);

test('project drafts include all folders, retain explicit selection and preserve earlier chat scopes', () => withStoreDir(async dir => {
  const platform = createNodePlatform();
  platform.fs.home = async () => dir;
  const web = `${dir}/web`;
  const api = `${dir}/api`;
  await Promise.all([platform.fs.mkdirp(web), platform.fs.mkdirp(api)]);
  const repo = await openStore(platform, { dir });
  const project = await repo.createProject({ name: 'Portal', path: web });
  if (!project) throw new Error('Expected project');
  const old = await repo.createConversation({ projectId: project.id });
  const apiId = await repo.addProjectFolder(project.id, api);
  const store = createStore();
  const persistence = createPersistence({ store, openStoreImpl: async () => repo });
  await persistence.init(makePartialPlatform({ ...platform, kind: 'bridge' }));
  const draft = await persistence.createNewChat(project.id);
  if (!draft) throw new Error('Expected draft');
  expect(draft.cwd).toBe(`${project.internalPath}/workspace`);
  expect(draft.additionalDirs).toEqual([web, api]);
  const docs = `${dir}/docs`;
  await platform.fs.mkdirp(docs);
  await persistence.projectFolders.add(project.id, docs);
  expect(draft.additionalDirs).toEqual([web, api, docs]);
  await persistence.ensureConversationFoldersPersisted(draft);
  expect((await repo.getEffectiveChatLocations(draft.id)).map(loc => loc.workingPath)).toEqual([web, api, docs]);
  await persistence.setConversationFolders(draft, [apiId]);
  expect(draft.cwd).toBe(`${project.internalPath}/workspace`);
  expect(draft.additionalDirs).toEqual([api]);
  await persistence.setConversationFolders(draft, []);
  expect(draft.additionalDirs).toEqual([web, api, docs]);
  expect((await repo.getEffectiveChatLocations(draft.id)).map(loc => loc.workingPath)).toEqual([web, api, docs]);
  expect((await repo.getEffectiveChatLocations(old!.id)).map(loc => loc.workingPath)).toEqual([web]);
}));
