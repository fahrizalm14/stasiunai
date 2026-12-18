import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { inTemp } from '../temp.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createPersistence } from '../../src/ui/persist.js';
import { getVisibleConversations } from '../../src/ui/stored-chat.js';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';

test('project and history actions use SQLite, with the final reply available to FTS at settlement', () => inTemp(async dir => {
  const platform = { ...createNodePlatform(), kind: 'bridge' };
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
  const projectId = store.state.projects[0].id;
  await persistence.updateProject(projectId, { name: 'Renamed project' });
  expect(store.state.projects[0].name).toBe('Renamed project');

  const conv = await persistence.createNewChat(projectId);
  expect(conv).toMatchObject({ projectId, activeModel: 'sonnet', activePermission: 'read-only' });
  await persistence.togglePinConversation(conv.id);
  await persistence.renameConversation(conv.id, 'Custom draft title');
  const searchable = Promise.withResolvers();
  const turns = createChatTurns({
    store, getPlatform: () => platform, getChats: persistence.getChatsService, scheduleFrame: queueMicrotask,
    startTurn: () => [
      { type: 'session', sessionId: 'saved-session' },
      { type: 'text', delta: 'Here is a unique answer' },
      { type: 'done', status: 'success' },
    ],
    onTurnSettled() { searchable.resolve(persistence.refreshConversations()); },
  });

  expect(turns.send('initial prompt')).toBe(true);
  await searchable.promise;
  expect(store.state.visibleConversationIds).toContain(conv.id);
  const ftsHits = await persistence.searchConversations('unique answer');
  expect(ftsHits.map(r => r.id)).toEqual([conv.id]);
  const chats = persistence.getChatsService();
  let opened = await chats.open(conv.id);
  expect(opened.conversation).toMatchObject({ title: 'Custom draft title', pinned: true, projectId });
  expect(opened.messages.at(-1)).toMatchObject({ status: 'done', text: 'Here is a unique answer' });
  expect(opened.sessions).toEqual({ claude: 'saved-session' });

  await persistence.renameConversation(conv.id, 'New title');
  await persistence.togglePinConversation(conv.id);
  await persistence.createProject({ name: 'Destination', path: dir });
  const destinationId = store.state.projects.find(project => project.name === 'Destination').id;
  await persistence.moveConversation(conv.id, destinationId);
  expect(conv.projectId).toBe(destinationId);
  opened = await chats.open(conv.id);
  expect(opened.conversation.projectId).toBe(destinationId);
  expect(opened.sessions).toEqual({ claude: 'saved-session' });

  const draft = await persistence.createNewChat();
  await persistence.moveConversation(draft.id, destinationId);
  expect(draft).toMatchObject({ projectId: destinationId, persisted: false, cwd: dir });
  const fullTitle = 'Ini adalah judul percakapan panjang yang tetap tersimpan utuh setelah dikirim.';
  const draftSettled = Promise.withResolvers();
  const draftTurns = createChatTurns({
    store, getPlatform: () => platform, getChats: persistence.getChatsService, scheduleFrame: queueMicrotask,
    startTurn: () => [{ type: 'done', status: 'success' }],
    onTurnSettled: draftSettled.resolve,
  });
  expect(draftTurns.send(`${fullTitle}\n\nLampiran: /example/file.txt`, fullTitle)).toBe(true);
  await draftSettled.promise;
  expect((await chats.open(draft.id)).conversation).toMatchObject({ projectId: destinationId, title: fullTitle });

  await persistence.archiveConversation(conv.id);
  opened = await chats.open(conv.id);
  expect(opened.conversation).toMatchObject({ title: 'New title', pinned: false, archived: true });
  expect(opened.messages).toHaveLength(2);
  expect(getVisibleConversations(store.state).some(c => c.id === conv.id)).toBe(false);
  await persistence.archiveProject(projectId);
  await persistence.archiveProject(destinationId);
  expect(store.state.projects).toEqual([]);
  expect((await chats.open(conv.id)).conversation.projectId).toBe(destinationId);

  const restartedStore = createStore();
  const restarted = createPersistence({
    store: restartedStore,
    openStoreImpl: host => openStore(host, { dir: join(dir, 'db') }),
  });
  await restarted.init(platform);
  expect(restartedStore.state.archivedConversationRows.map(row => row.id)).toEqual([conv.id]);
  await restarted.openConversation(conv.id);
  const archived = restartedStore.getActiveConversation();
  expect(archived).toMatchObject({ id: conv.id, archived: true, loaded: true });
  expect(archived.messages.at(-1).text).toBe('Here is a unique answer');
  expect(getVisibleConversations(restartedStore.state).map(chat => chat.id)).not.toContain(conv.id);
  await restarted.createNewChat();
  await restarted.openConversation(conv.id);
  expect(restartedStore.getActiveConversation().id).toBe(conv.id);
}));
