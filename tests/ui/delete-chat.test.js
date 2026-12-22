import { expect, test } from 'bun:test';
import { createDeleteChatDialog } from '../../src/ui/delete-chat-dialog.js';
import { createPersistence } from '../../src/ui/persist.js';
import { createStore } from '../../src/ui/state.js';
import { getVisibleConversations } from '../../src/ui/stored-chat.js';
import { waitFor, withDOM } from './dom-fixture.js';

const globalDefaults = { agent: 'claude', model: 'custom-model', cwd: '/global', permission: 'read-only', effort: 'low' };
const row = (id, fields = {}) => ({ id, title: id, createdAt: 1, updatedAt: 1, ...fields });

test('confirming the delete dialog calls onConfirm with the chat id and closes', () => withDOM(async root => {
  const calls = [];
  const dialog = createDeleteChatDialog(root, { onConfirm: async id => { calls.push(id); } });
  const el = root.querySelector('dialog');

  dialog.open('c1', 'Rapat awal');
  expect(el.open).toBe(true);
  expect(el.querySelector('.dialog-body').textContent).toContain('Rapat awal');
  el.querySelector('.btn-secondary').dispatchEvent(new Event('click'));
  expect(el.open).toBe(false);
  expect(calls).toEqual([]);

  dialog.open('c2', 'Rapat berikut');
  el.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => el.open, false);
  expect(calls).toEqual(['c2']);
}));

test('a failed delete keeps the dialog open with an error message', () => withDOM(async root => {
  const dialog = createDeleteChatDialog(root, { onConfirm: async () => { throw new Error('locked'); } });
  const el = root.querySelector('dialog');
  dialog.open('c1', 'Rapat');
  el.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => el.querySelector('.is-error').hidden, false);
  expect(el.open).toBe(true);
  expect(el.querySelector('.is-error').textContent).toContain('Gagal menghapus');
}));

test('cleanup retries without deleting the same conversation a second time', () => withDOM(async root => {
  let deletes = 0;
  let retries = 0;
  const dialog = createDeleteChatDialog(root, {
    async onConfirm() { deletes++; return 1; },
    async onRetryCleanup() { retries++; return 0; },
  });
  dialog.open('c1', 'Rapat');
  const el = root.querySelector('dialog');
  const confirm = el.querySelector('.btn-primary');
  confirm.dispatchEvent(new Event('click'));
  await waitFor(() => confirm.textContent, 'Bersihkan lagi');
  expect(el.open).toBe(true);
  confirm.dispatchEvent(new Event('click'));
  await waitFor(() => el.open, false);
  expect([deletes, retries]).toEqual([1, 1]);
}));

test('deleting a saved chat removes it from the sidebar state; a running chat is refused', async () => {
  const deleted = [];
  const chats = [row('a'), row('b')];
  const store = createStore();
  store.state.platformMode = 'bridge';
  const persistence = createPersistence({
    store,
    openStoreImpl: async () => ({ getSetting: async () => globalDefaults }),
    createChats: () => ({
      list: async () => chats.filter(item => !deleted.includes(item.id)),
      delete: async id => { deleted.push(id); return true; },
    }),
    createProjects: () => ({ list: async () => [], resolveDefaults: async () => globalDefaults }),
  });
  await persistence.init({ kind: 'bridge' });

  store.state.conversations.find(conv => conv.id === 'a').running = true;
  await expect(persistence.deleteConversation('a')).rejects.toThrow('Hentikan agen');
  expect(deleted).toEqual([]);

  store.state.conversations.find(conv => conv.id === 'a').running = false;
  await persistence.deleteConversation('b');
  expect(deleted).toEqual(['b']);
  const ids = getVisibleConversations(store.state).map(conv => conv.id);
  expect(ids).toContain('a');
  expect(ids).not.toContain('b');
});

test('a background subtask still using a chat folder blocks deletion until it settles', async () => {
  const deleted = [];
  const chats = [row('a'), row('b')];
  const store = createStore();
  store.state.platformMode = 'bridge';
  const persistence = createPersistence({
    store,
    openStoreImpl: async () => ({ getSetting: async () => globalDefaults }),
    createChats: () => ({
      list: async () => chats.filter(item => !deleted.includes(item.id)),
      delete: async id => { deleted.push(id); return true; },
    }),
    createProjects: () => ({ list: async () => [], resolveDefaults: async () => globalDefaults }),
  });
  await persistence.init({ kind: 'bridge' });
  const event = { kind: 'tool', title: 'Subagen', key: 'task-1', background: true };
  store.backgroundWork.start({ owner: 'turn-1', conversationId: 'a', cwd: '/work/a', event: { ...event, state: 'running' } });
  await expect(persistence.deleteConversation('a')).rejects.toThrow('folder percakapan');
  expect(deleted).toEqual([]);
  store.backgroundWork.settle('turn-1', { ...event, state: 'done' });
  await persistence.deleteConversation('a');
  expect(deleted).toEqual(['a']);
});

test('the delete dialog explains when a background task still blocks the chat', () => withDOM(async root => {
  const dialog = createDeleteChatDialog(root, {
    onConfirm: async () => {
      throw Object.assign(new Error(
        'Hentikan agen atau tunggu tugas latar belakang yang masih memakai folder percakapan ini selesai sebelum menghapus percakapan.',
      ), { code: 'EBUSY' });
    },
  });
  const el = root.querySelector('dialog');
  dialog.open('a', 'Rapat');
  el.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => el.querySelector('.is-error').hidden, false);
  expect(el.querySelector('.is-error').textContent).toContain('tugas latar belakang');
  expect(el.querySelector('.is-error').textContent).toContain('folder percakapan');
}));

test('the chat menu offers Hapus after Arsipkan and passes the chat id and title', () => withDOM(async root => {
  const { createSidebar } = await import('../../src/ui/sidebar.js');
  const store = createStore();
  const conv = store.getActiveConversation();
  conv.persisted = true;
  conv.title = 'Rapat awal';
  const menus = [];
  const deletes = [];
  const sidebar = createSidebar(root, {
    onNewChat() {},
    onSelectConversation() {},
    onRenameConversation() {},
    onTogglePin() {},
    onArchiveConversation() {},
    onDeleteConversation: (id, title) => deletes.push([id, title]),
    onNewProject() {},
    onEditProject() {},
    onArchiveProject() {},
    onOpenMenu: opts => menus.push(opts),
    onOpenSettings() {},
  });
  sidebar.render(store.state);
  root.querySelector('.item-menu-btn').dispatchEvent(new Event('click'));
  const labels = menus[0].items.map(item => item.label);
  expect(labels.slice(-2)).toEqual(['Arsipkan', 'Hapus']);
  menus[0].items.at(-1).onSelect();
  expect(deletes).toEqual([[conv.id, 'Rapat awal']]);
}));

test('deleting the only active chat selects a draft before notifying views', async () => {
  const store = createStore();
  const original = store.getActiveConversation();
  original.persisted = true;
  original.title = 'Chat terakhir';
  const observed = [];
  let deleted = false;
  const persistence = createPersistence({
    store,
    openStoreImpl: async () => ({ getSetting: async () => globalDefaults }),
    createChats: () => ({
      list: async () => deleted ? [] : [row(original.id)],
      delete: async () => { deleted = true; return true; },
    }),
    createProjects: () => ({
      list: async () => [],
      resolveDefaults: async () => {
        if (deleted) throw new Error('SQLite unavailable');
        return globalDefaults;
      },
    }),
  });
  await persistence.init({ kind: 'bridge' });
  store.subscribe(() => observed.push(store.getActiveConversation()?.id));
  await persistence.deleteConversation(original.id);
  const draft = store.getActiveConversation();
  expect(draft.id).not.toBe(original.id);
  expect(draft.messages).toEqual([]);
  expect(observed).toContain(draft.id);
  expect(observed).not.toContain(undefined);
});
