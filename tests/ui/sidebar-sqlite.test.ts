import { realpath } from 'node:fs/promises';
import { openNotificationChat } from '../../src/ui/notification-click.js';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { inTemp } from '../temp.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createPersistence } from '../../src/ui/persist.js';
import { getVisibleConversations } from '../../src/ui/stored-chat.js';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import type { Platform } from '../../src/platform/contract.js';
import type { AgentEvent } from '../../src/core/types.js';
import { requireItem, requireLast } from './dom-fixture.js';

test('project and history actions use SQLite, with the final reply available to FTS at settlement', () => inTemp(async dir => {
  const platform: Platform = { ...createNodePlatform(), kind: 'bridge' };
  platform.fs.home = async () => dir;
  const store = createStore();
  store.state.platformMode = 'bridge';
  const persistence = createPersistence({
    store,
    openStoreImpl: host => openStore(host, { dir: join(dir, 'db') }),
  });
  await persistence.init(platform);
  expect(store.state.storageReady).toBe(true);
  await expect(persistence.createProject({ name: 'Invalid', path: join(dir, 'missing') })).rejects.toThrow('Folder proyek');
  await persistence.saveGlobalDefaults({ agent: 'claude', model: 'haiku', effort: 'low', cwd: dir, permission: 'read-only' });
  await persistence.createProject({ name: 'Project', path: dir, defaultModel: 'sonnet' });
  const projectId = requireItem(store.state.projects, () => true, 'created project').id;
  await persistence.updateProject(projectId, { name: 'Renamed project' });
  expect(store.state.projects[0]?.name).toBe('Renamed project');

  const conv = await persistence.createNewChat(projectId);
  if (!conv) throw new Error('Expected created conversation');
  expect(conv).toMatchObject({ projectId, activeModel: 'sonnet', activePermission: 'read-only' });
  await persistence.togglePinConversation(conv.id);
  await persistence.renameConversation(conv.id, 'Custom draft title');
  const searchable = Promise.withResolvers<unknown>();
  const turns = createChatTurns({
    store, getPlatform: () => platform, getChats: persistence.getChatsService, scheduleFrame: queueMicrotask,
    async *startTurn(): AsyncGenerator<AgentEvent> {
      yield { type: 'session', sessionId: 'saved-session' };
      yield { type: 'text', delta: 'Here is a unique answer' };
      yield { type: 'done', status: 'success' };
    },
    onTurnSettled() { searchable.resolve(persistence.refreshConversations()); },
  });

  expect(turns.send('initial prompt')).toBe(true);
  await searchable.promise;
  expect(store.state.visibleConversationIds).toContain(conv.id);
  const ftsHits = await persistence.searchConversations('unique answer');
  expect(ftsHits.map(r => r.id)).toEqual([conv.id]);
  const chats = persistence.getChatsService();
  if (!chats) throw new Error('Expected chats service');
  let opened = await chats.open(conv.id);
  if (!opened) throw new Error('Expected opened conversation');
  expect(opened.conversation).toMatchObject({ title: 'Custom draft title', pinned: true, projectId });
  expect(opened.messages.at(-1)).toMatchObject({ status: 'done', text: 'Here is a unique answer' });
  expect(opened.sessions).toEqual({ claude: 'saved-session' });

  await persistence.renameConversation(conv.id, 'New title');
  await Promise.all([
    persistence.togglePinConversation(conv.id, false),
    persistence.togglePinConversation(conv.id, false),
  ]);
  expect(conv.pinned).toBe(false);
  await persistence.createProject({ name: 'Destination', path: dir });
  const destinationId = requireItem(store.state.projects, project => project.name === 'Destination', 'Destination project').id;
  await persistence.moveConversation(conv.id, destinationId);
  expect(conv.projectId).toBe(destinationId);
  opened = await chats.open(conv.id);
  if (!opened) throw new Error('Expected reopened conversation');
  expect(opened.conversation.projectId).toBe(destinationId);
  expect(opened.sessions).toEqual({});

  const draft = await persistence.createNewChat();
  if (!draft) throw new Error('Expected draft conversation');
  await persistence.moveConversation(draft.id, destinationId);
  expect(draft).toMatchObject({ projectId: destinationId, persisted: false,
    cwd: join(dir, '.stasiunai', 'projects', destinationId, 'workspace'), additionalDirs: [dir],
  });
  const fullTitle = 'Ini adalah judul percakapan panjang yang tetap tersimpan utuh setelah dikirim.';
  const draftSettled = Promise.withResolvers<unknown>();
  const draftTurns = createChatTurns({
    store, getPlatform: () => platform, getChats: persistence.getChatsService, scheduleFrame: queueMicrotask,
    async *startTurn(): AsyncGenerator<AgentEvent> {
      yield { type: 'done', status: 'success' };
    },
    onTurnSettled: () => { draftSettled.resolve(undefined); },
  });
  expect(draftTurns.send(`${fullTitle}\n\nLampiran: /example/file.txt`, fullTitle)).toBe(true);
  await draftSettled.promise;
  expect((await chats.open(draft.id))?.conversation).toMatchObject({ projectId: destinationId, title: fullTitle });

  await persistence.archiveConversation(conv.id);
  opened = await chats.open(conv.id);
  if (!opened) throw new Error('Expected archived conversation');
  expect(opened.conversation).toMatchObject({ title: 'New title', pinned: false, archived: true });
  expect(opened.messages).toHaveLength(2);
  expect(getVisibleConversations(store.state).some(c => c.id === conv.id)).toBe(false);
  await persistence.archiveProject(projectId);
  await persistence.archiveProject(destinationId);
  expect(store.state.projects).toEqual([]);
  expect((await chats.open(conv.id))?.conversation.projectId).toBe(destinationId);

  const restartedStore = createStore();
  const restarted = createPersistence({
    store: restartedStore,
    openStoreImpl: host => openStore(host, { dir: join(dir, 'db') }),
  });
  await restarted.init(platform);
  expect(restartedStore.state.archivedConversationRows.map(row => row.id)).toEqual([conv.id]);
  let opening: Promise<void> | undefined;
  openNotificationChat(restartedStore.state, conv.id, id => { opening = restarted.openConversation(id); }, message => {
    throw new Error(message);
  });
  await opening;
  const archived = restartedStore.getActiveConversation();
  expect(archived).toMatchObject({ id: conv.id, archived: true, loaded: true });
  expect(requireLast(archived.messages, 'archived assistant message').text).toBe('Here is a unique answer');
  expect(getVisibleConversations(restartedStore.state).map(chat => chat.id)).not.toContain(conv.id);
  await restarted.createNewChat();
  await restarted.openConversation(conv.id);
  expect(restartedStore.getActiveConversation().id).toBe(conv.id);
}));

test('free chats isolate agent writes, reopen the same folder and move history into a project', () => inTemp(async dir => {
  const node = createNodePlatform();
  const home = await realpath(dir);
  const platform: Platform = { ...node, kind: 'bridge', fs: { ...node.fs, home: async () => home } };
  const repo = await openStore(platform, { dir: join(dir, 'db') });
  async function launch() {
    const store = createStore();
    store.state.platformMode = 'bridge';
    const persistence = createPersistence({ store, openStoreImpl: async () => repo });
    await persistence.init(platform);
    return { store, persistence };
  }
  const { store, persistence } = await launch();
  const chat = store.getActiveConversation();
  chat.activeModel = 'sonnet';
  chat.configuredModel = true;
  const settled = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const turns = createChatTurns({
    store, getPlatform: () => platform, getChats: persistence.getChatsService, scheduleFrame: queueMicrotask,
    async *startTurn(_, agent, options): AsyncGenerator<AgentEvent> {
      calls.push([agent, options.cwd, options.protectWrites, await platform.fs.exists(options.cwd!)]);
      yield { type: 'session', sessionId: 'free-session' };
      yield { type: 'text', delta: 'Jawaban bebas' };
      yield { type: 'done', status: 'success' };
    },
    onTurnSettled() { settled.resolve(); },
  });
  expect(turns.send('Pertanyaan bebas')).toBe(true);
  await settled.promise;
  const folder = join(home, '.stasiunai', 'artifacts', chat.id, 'output');
  expect(calls).toEqual([[chat.activeAgent, folder, true, true]]);
  expect((await persistence.createNewChat())?.cwd).not.toBe(folder);
  const reopened = await launch();
  await reopened.persistence.openConversation(chat.id);
  const loaded = reopened.store.getActiveConversation();
  expect(loaded).toMatchObject({ cwd: folder, freeChatId: chat.id, projectId: null });
  const projectId = await reopened.persistence.createProject({ name: 'Baru', path: home });
  await reopened.persistence.applyProjectToActive(projectId);
  expect(loaded).toMatchObject({ projectId, sessions: {},
    cwd: join(home, '.stasiunai', 'projects', projectId, 'workspace'), additionalDirs: [home],
  });
  expect(loaded.messages.at(-1)?.text).toBe('Jawaban bebas');
  expect((await repo.getConversation(chat.id))?.projectId).toBe(projectId);
}), 20000);
