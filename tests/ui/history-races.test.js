import { expect, test } from 'bun:test';
import { createPersistence } from '../../src/ui/persist.js';
import { createStore, canSendTurn, selectedModel } from '../../src/ui/state.js';
import { getVisibleConversations, mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { createComposer } from '../../src/ui/composer.js';
import { withDOM } from './dom-fixture.js';

const globalDefaults = { agent: 'claude', model: 'custom-model', cwd: '/global', permission: 'read-only', effort: 'low' };
const row = (id, fields = {}) => ({ id, title: id, createdAt: 1, updatedAt: 1, ...fields });

test('new chat restores unsent composers per project after opening history', () => withDOM(async root => {
  const { store, platform, persistence } = setup({ chats: { list: async () => [row('saved')] } });
  await persistence.init(platform);
  const composer = createComposer(root, {});
  const input = root.querySelector('.composer-textarea');
  const first = await persistence.createNewChat();
  composer.render(store.state, first);
  input.value = 'Pesan awal belum dikirim';
  await persistence.openConversation('saved');
  composer.render(store.state, store.getActiveConversation());
  const project = await persistence.createNewChat('p1');
  composer.render(store.state, project);
  input.value = 'Draf proyek';
  expect(await persistence.createNewChat()).toBe(first);
  composer.render(store.state, first);
  expect(input.value).toBe('Pesan awal belum dikirim');
  expect(await persistence.createNewChat()).toBe(first);
  expect(await persistence.createNewChat('p1')).toBe(project);
  composer.render(store.state, project);
  expect(input.value).toBe('Draf proyek');
}));

function setup({ chats = {}, projects = {}, openStoreImpl, mode = 'bridge' } = {}) {
  const store = createStore();
  store.state.platformMode = mode;
  const platform = { kind: mode };
  const service = { list: async () => [], ...chats };
  const persistence = createPersistence({
    store,
    openStoreImpl: openStoreImpl ?? (async () => ({ getSetting: async () => globalDefaults })),
    createChats: () => service,
    createProjects: () => ({ list: async () => [], resolveDefaults: async () => globalDefaults, ...projects }),
  });
  const chatTurns = startTurn => createChatTurns({
    store, getPlatform: () => platform, getChats: persistence.getChatsService, startTurn, scheduleFrame: queueMicrotask,
  });
  return { store, platform, persistence, chatTurns };
}

function settled(store, conv) {
  if (!conv.running) return Promise.resolve();
  return new Promise(resolve => {
    const off = store.subscribe(() => {
      if (!conv.running) { off(); resolve(); }
    });
  });
}

test('desktop opens its store only once after grant; fake, demo and node skip storage', async () => {
  const disk = Promise.withResolvers();
  let opens = 0;
  const { store, platform, persistence, chatTurns } = setup({
    mode: 'desktop',
    openStoreImpl: () => { opens++; return disk.promise; },
  });
  for (const kind of ['fake', 'demo', 'node']) await persistence.init({ kind });
  for (const accessState of ['unknown', 'denied', 'prompt', 'unavailable']) {
    store.state.accessState = accessState;
    await persistence.init(platform);
  }
  expect(opens).toBe(0);
  store.state.accessState = 'granted';
  const opened = persistence.init(platform);
  expect(persistence.init(platform)).toBe(opened);
  expect(chatTurns(() => []).send('before defaults')).toBe(false);
  disk.resolve({ getSetting: async () => globalDefaults });
  await opened;
  expect(opens).toBe(1);
  expect(store.state.storageReady).toBe(true);
  expect(store.getActiveConversation().cwd).toBe('/global');
});

test('failed store startup unlocks memory chat and shows a single storage error', async () => {
  const { store, platform, persistence, chatTurns } = setup({
    openStoreImpl: async () => { throw new Error('disk unavailable'); },
  });
  const conv = store.getActiveConversation();
  conv.activeModel = 'sonnet';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  await persistence.init(platform);
  await persistence.init(platform);
  const turns = chatTurns(() => [{ type: 'text', delta: 'still works' }, { type: 'done', status: 'success' }]);
  expect(turns.send('offline')).toBe(true);
  await settled(store, conv);
  expect(conv.messages.at(-1).text).toBe('still works');
  expect(conv.persisted).toBe(false);
  expect(store.state.storageError).toContain('memori sementara');
});

test('a pending history read is shared, blocks sending, and restores all sessions and global context', async () => {
  const read = Promise.withResolvers();
  let reads = 0;
  const saved = row('saved');
  const { store, platform, persistence, chatTurns } = setup({
    chats: { list: async () => [saved], open: () => { reads++; return read.promise; } },
  });
  await persistence.init(platform);
  const first = persistence.openConversation('saved');
  const second = persistence.openConversation('saved');
  const savedConv = store.getActiveConversation();
  expect(reads).toBe(1);
  expect(canSendTurn(store.state, savedConv)).toBe(false);
  expect(chatTurns(() => []).send('too soon')).toBe(false);
  const draft = await persistence.createNewChat();
  read.resolve({
    conversation: saved,
    messages: [{ id: 'reply', role: 'assistant', agent: 'codex', model: 'saved-model', status: 'streaming' }],
    sessions: { claude: 'claude-1', codex: 'codex-1', agy: 'agy-1' },
  });
  await Promise.all([first, second]);
  expect(store.getActiveConversation()).toBe(draft);
  await persistence.openConversation('saved');
  expect(savedConv).toMatchObject({
    loaded: true, activeAgent: 'codex', cwd: '/global', activePermission: 'read-only',
    sessions: { claude: 'claude-1', codex: 'codex-1', agy: 'agy-1' },
  });
  expect(selectedModel(store.state, savedConv)?.id).toBe('saved-model');
  expect(savedConv.messages[0].status).toBe('interrupted');
  expect(mapStoredMessage({ role: 'assistant', status: 'streaming', steps: [{ state: 'running' }] }).steps[0].state)
    .toBe('error');
});

test('history read failure keeps send locked and reopening retries the read', async () => {
  const saved = row('saved');
  let reads = 0;
  const { store, platform, persistence } = setup({ chats: {
    list: async () => [saved],
    async open() {
      if (++reads === 1) throw new Error('locked');
      return { conversation: saved, messages: [], sessions: {} };
    },
  } });
  await persistence.init(platform);
  await persistence.openConversation('saved');
  const conv = store.getActiveConversation();
  expect(conv.loadError).toContain('Gagal membuka');
  expect(canSendTurn(store.state, conv)).toBe(false);
  await persistence.openConversation('saved');
  expect(conv.loadError).toBe('');
  expect(canSendTurn(store.state, conv)).toBe(true);
});

test('first send locks immediately, archive waits for the new ID, and an archived turn finishes in the background', async () => {
  const created = Promise.withResolvers();
  const stream = Promise.withResolvers();
  const finalWrite = Promise.withResolvers();
  const terminal = Promise.withResolvers();
  const events = [];
  const archives = [];
  const { store, platform, persistence, chatTurns } = setup({ chats: {
    create: () => created.promise,
    beginTurn: async input => input,
    archive: async (id, archived) => { archives.push([id, archived]); },
    recordEvent(turn, event) {
      events.push([turn.conversationId, event.type]);
      if (event.type === 'done') { terminal.resolve(); return finalWrite.promise; }
    },
  } });
  await persistence.init(platform);
  const conv = store.getActiveConversation();
  const turns = chatTurns(() => stream.promise);
  expect(turns.send('first')).toBe(true);
  expect(turns.send('second')).toBe(false);
  const archive = persistence.archiveConversation(conv.id);
  const other = await persistence.createNewChat();
  created.resolve({ id: 'db-id' });
  await archive;
  expect(archives).toEqual([['db-id', true]]);
  expect(store.getActiveConversation()).toBe(other);
  expect(store.countRunning()).toBe(1);
  expect(getVisibleConversations(store.state)).not.toContain(conv);
  stream.resolve([{ type: 'text', delta: 'finished' }, { type: 'done', status: 'success' }]);
  await terminal.promise;
  expect(conv.running).toBe(true);
  finalWrite.resolve();
  await settled(store, conv);
  expect(store.countRunning()).toBe(0);
  expect(events).toEqual([['db-id', 'text'], ['db-id', 'meta'], ['db-id', 'done']]);
});

test.each(['stop while inserting', 'adapter throws', 'stream ends without done'])('persists terminal event when %s', async scenario => {
  const inserted = Promise.withResolvers();
  const events = [];
  const { store, platform, persistence, chatTurns } = setup({ chats: {
    create: async () => row('new'),
    beginTurn: () => inserted.promise,
    recordEvent(_turn, event) { events.push(event); },
  } });
  await persistence.init(platform);
  let starts = 0;
  const turns = chatTurns(() => {
    starts++;
    if (scenario === 'adapter throws') throw new Error('spawn failed');
    return [{ type: 'text', delta: 'partial' }];
  });
  const conv = store.getActiveConversation();
  turns.send('first');
  const stopped = scenario === 'stop while inserting';
  if (stopped) turns.stop();
  inserted.resolve({});
  await settled(store, conv);
  expect(starts).toBe(stopped ? 0 : 1);
  expect(events.at(-1)).toEqual({ type: 'done', status: stopped ? 'stopped' : 'error' });
  expect(events.filter(event => event.type === 'done')).toHaveLength(1);
});

test('stale list refresh cannot override newer refresh; pin then recency wins', async () => {
  const old = Promise.withResolvers();
  let calls = 0;
  const recent = row('recent', { projectId: 'p1', updatedAt: Date.now() + 1000 });
  const pinned = row('pinned', { projectId: 'p1', updatedAt: 10, pinned: true });
  const { store, platform, persistence } = setup({ chats: { list: async filter => {
    calls += 1;
    if (filter.query === 'match') return [recent];
    if (calls === 2) return old.promise;
    return [row('global'), pinned, recent];
  } } });
  await persistence.init(platform);
  const initial = store.getActiveConversation();
  const stale = persistence.refreshConversations();
  const fresh = persistence.refreshConversations();
  await fresh;
  const local = await persistence.createNewChat('p1');
  old.resolve([row('stale hit')]);
  await stale;
  expect(getVisibleConversations(store.state).map(conv => conv.id)).toEqual(['pinned', 'recent', 'global']);
  // Unsent chats stay hidden, but each project's draft remains reachable.
  expect(store.state.conversations.filter(conv => !conv.persisted).map(conv => conv.id)).toEqual([local.id, initial.id]);
  expect(initial.id).not.toBe(local.id);
  const hits = await persistence.searchConversations('match');
  expect(hits.map(r => r.id)).toEqual(['recent']);
});

test('failed rename, pin and archive leave conversation state intact', async () => {
  const saved = row('saved');
  const fail = async () => { throw new Error('locked'); };
  const { store, platform, persistence } = setup({
    chats: { list: async () => [saved], rename: fail, pin: fail, archive: fail },
  });
  await persistence.init(platform);
  await persistence.renameConversation('saved', 'new name');
  await persistence.togglePinConversation('saved');
  await persistence.archiveConversation('saved');
  const visible = getVisibleConversations(store.state).find(conv => conv.id === 'saved');
  expect(visible).toMatchObject({ title: 'saved', pinned: false, archived: false });
  expect(store.state.historyError).toContain('Gagal mengubah');
});

test('project agent override drops the global model and per-message options take precedence', async () => {
  const project = { id: 'p1', name: 'Project', defaultAgent: 'agy', defaultModel: null };
  const { store, platform, persistence, chatTurns } = setup({
    projects: {
      list: async () => [project],
      resolveDefaults: async id => id ? { ...globalDefaults, agent: 'agy', cwd: '/project', remote: true } : globalDefaults,
    },
    chats: { create: async input => ({ ...row('new'), ...input }), beginTurn: async input => input, recordEvent() {} },
  });
  await persistence.init(platform);
  const conv = await persistence.createNewChat('p1');
  expect(conv).toMatchObject({ activeAgent: 'agy', activeModel: '', cwd: '/project', remote: true });
  store.state.modelsByAgent.claude = [{ id: 'haiku', label: 'Haiku', efforts: ['medium'] }];
  Object.assign(conv, { activeAgent: 'claude', activeModel: 'haiku', activeEffort: 'medium', cwd: '/override', activePermission: 'edit' });
  const calls = [];
  const turns = chatTurns((_platform, agent, options) => {
    calls.push({ agent, ...options });
    return [{ type: 'done', status: 'success' }];
  });
  expect(turns.send('override')).toBe(true);
  await settled(store, conv);
  expect(calls[0]).toMatchObject({ agent: 'claude', model: 'haiku', cwd: '/override', permission: 'edit' });
  expect(calls[0].remote).toBeUndefined();
});

test('a slow new-chat defaults read cannot replace a newer conversation selection', async () => {
  const defaults = Promise.withResolvers();
  const project = { id: 'p1', defaultAgent: 'claude' };
  const { store, platform, persistence } = setup({
    projects: {
      list: async () => [project],
      resolveDefaults: id => id ? defaults.promise : globalDefaults,
    },
  });
  await persistence.init(platform);
  const original = store.getActiveConversation();
  const pending = persistence.createNewChat('p1');
  await persistence.openConversation(original.id);
  defaults.resolve(globalDefaults);
  expect(await pending).toBeUndefined();
  expect(store.getActiveConversation()).toBe(original);
});

test('persistent retry keeps the visible prompt sequence aligned and reports a failed terminal save', async () => {
  const prompts = [];
  const { store, platform, persistence, chatTurns } = setup({ chats: {
    create: async () => row('new'),
    async beginTurn(input) { prompts.push(input.prompt); return input; },
    recordEvent(_turn, event) {
      if (prompts.length === 2 && event.type === 'done') return Promise.reject(new Error('disk full'));
    },
  } });
  await persistence.init(platform);
  const turns = chatTurns(() => [{ type: 'done', status: prompts.length === 1 ? 'error' : 'success' }]);
  const conv = store.getActiveConversation();
  turns.send('retry this');
  await settled(store, conv);
  expect(turns.retry(conv.messages.at(-1).id)).toBe(true);
  await settled(store, conv);
  expect(conv.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(prompts);
  expect(prompts).toEqual(['retry this', 'retry this']);
  expect(conv.messages.at(-1)).toMatchObject({ status: 'done', notes: ['Gagal menyimpan'] });
});

test('resetting a permission immediately inherits the project or global preset, including without storage', async () => {
  const { persistence, store, platform } = setup();
  const chat = store.getActiveConversation();
  await persistence.setConversationPermission(chat, 'ask');
  await persistence.setConversationPermission(chat, null);
  expect(chat.permissionOverride).toBe(false);
  await persistence.init(platform);
  await persistence.setConversationPermission(chat, 'edit');
  const reset = persistence.setConversationPermission(chat, null);
  expect(chat.activePermission).toBe('read-only');
  await reset;
  store.state.projects.push({ id: 'p', permission: 'ask' });
  chat.projectId = 'p';
  await persistence.setConversationPermission(chat, null);
  expect(chat).toMatchObject({ activePermission: 'ask', permissionOverride: false });
});

test('sending waits for queue recovery and can resume even if restoration reports an error', async () => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const persistence = createPersistence({
    store, openStoreImpl: async () => ({ getSetting: async () => globalDefaults }),
    createChats: () => ({ list: async () => [] }),
    createProjects: () => ({ list: async () => [], resolveDefaults: async () => globalDefaults }),
    onStorageReady: async () => { entered.resolve(); await gate.promise; throw new Error('unavailable'); },
  });
  const init = persistence.init({ kind: 'bridge' });
  await entered.promise;
  expect(canSendTurn(store.state, store.getActiveConversation())).toBe(false);
  gate.resolve();
  await init;
  expect(canSendTurn(store.state, store.getActiveConversation())).toBe(true);
  expect(store.state.storageReady).toBe(true);
  expect(store.state.historyError).toContain('antrean');
});

test('open chats follow saved permissions while an explicit override survives a project move', async () => {
  const project = { id: 'p', name: 'Example', permission: 'ask' };
  const { store, platform, persistence } = setup({
    openStoreImpl: async () => ({ getSetting: async () => globalDefaults, setSetting: async () => {} }),
    projects: {
      list: async () => [project],
      update: async (_id, patch) => ({ ...project, ...patch }),
      resolveDefaults: async id => id ? project : globalDefaults,
    },
  });
  await persistence.init(platform);
  const first = store.getActiveConversation();
  const other = await persistence.createNewChat('p');
  await persistence.saveGlobalDefaults({ permission: 'edit' });
  expect(first.activePermission).toBe('edit');
  expect(other.activePermission).toBe('ask');
  await persistence.setConversationPermission(first, 'read-only');
  await persistence.moveConversation(first.id, 'p');
  expect(first.activePermission).toBe('read-only');
  await persistence.updateProject('p', { permission: 'edit' });
  expect(other.activePermission).toBe('edit');
  expect(first.activePermission).toBe('read-only');
});
