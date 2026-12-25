import { expect, test } from 'bun:test';
import { createComposer } from '../../src/ui/composer.js';
import { createPopoverMenu } from '../../src/ui/conv-menu.js';
import { createSettingsDialog } from '../../src/ui/gate.js';
import { createProjectDialog } from '../../src/ui/projects.js';
import { createSidebar } from '../../src/ui/sidebar.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { createTaskFeatures } from '../../src/ui/task-wiring.js';
import { sidebarConversationStatus } from '../../src/ui/task-panel.js';
import { enter, waitFor, withDOM } from './dom-fixture.js';

function key(key, target = document) {
  return target.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
}

test('project actions stay distinct and only an internal chat drag can move a conversation', () => withDOM(root => {
  const store = createStore();
  const conv = store.getActiveConversation();
  conv.persisted = true;
  store.state.projects = [{ id: 'pa', name: 'A' }, { id: 'pb', name: 'B' }];
  const calls = [];
  const sidebar = createSidebar(root, {
    onNewChatInProject: id => calls.push(['new', id]),
    onOpenMenu: () => calls.push(['menu']),
    onMoveConversation: (id, projectId) => {
      calls.push(['move', id, projectId]);
      conv.projectId = projectId;
      sidebar.render(store.state);
    },
  });
  sidebar.render(store.state);
  const [first, second] = root.querySelectorAll('.project-row');
  const lists = () => root.querySelectorAll('.project-conv-list');
  first.querySelector('.project-new-chat-btn').dispatchEvent(new Event('click'));
  first.querySelector('.project-menu-btn').dispatchEvent(new Event('click'));
  expect(first.querySelector('.item-menu-btn')).toBeNull();
  expect(calls).toEqual([['new', 'pa'], ['menu']]);

  const select = root.querySelector('.conv-item');
  const dataTransfer = { types: [], setData(type) { this.types.push(type); } };
  const drag = (target, type) => target.dispatchEvent(
    Object.assign(new Event(type, { cancelable: true }), { dataTransfer }),
  );
  expect(drag(second, 'drop')).toBe(true);
  expect(select.draggable).toBe(true);
  drag(select, 'dragstart');
  expect(drag(first, 'dragover')).toBe(false);
  expect(first.className).toContain('is-drop-target');
  drag(first, 'dragleave');
  expect(first.className).not.toContain('is-drop-target');
  // The chat list under the project header is part of the drop area and highlights that header.
  expect(drag(lists()[0], 'dragover')).toBe(false);
  expect(first.className).toContain('is-drop-target');
  drag(lists()[0], 'dragleave');
  expect(first.className).not.toContain('is-drop-target');
  expect(drag(second, 'dragover')).toBe(false);
  expect(drag(second, 'drop')).toBe(false);
  expect(second.className).not.toContain('is-drop-target');
  expect(lists()[1].contains(select)).toBe(true);
  drag(select, 'dragstart');
  expect(drag(second, 'drop')).toBe(true);
  expect(calls).toEqual([['new', 'pa'], ['menu'], ['move', conv.id, 'pb']]);
}));

test('sidebar menu and inline rename retain keyboard focus during a background render', () => withDOM(root => {
  const store = createStore();
  const conv = store.getActiveConversation();
  conv.persisted = true;
  conv.title = '<img src=x>';
  const actions = [];
  const popover = createPopoverMenu(root);
  const sidebarMount = document.createElement('aside');
  root.append(sidebarMount);
  const sidebar = createSidebar(sidebarMount, {
    onOpenMenu: popover.open,
    onRenameConversation: (id, title) => actions.push([id, title]),
  });
  sidebar.render(store.state);
  const trigger = root.querySelector('.item-menu-btn');
  expect(root.querySelector('.conv-title').textContent).toBe('<img src=x>');
  trigger.focus();
  trigger.dispatchEvent(new Event('click'));
  const first = root.querySelector('.popover-item');
  expect(document.activeElement).toBe(first);
  expect(trigger.attrs.get('aria-expanded')).toBe('true');
  conv.running = true;
  sidebar.render(store.state);
  expect(root.querySelector('.item-menu-btn')).toBe(trigger);
  key('ArrowDown');
  expect(document.activeElement.textContent).toBe('Sematkan');
  key('Escape');
  expect(document.activeElement).toBe(trigger);
  expect(trigger.attrs.get('aria-expanded')).toBe('false');

  trigger.dispatchEvent(new Event('click'));
  document.dispatchEvent(new Event('pointerdown'));
  expect(root.querySelector('.popover-menu').hidden).toBe(true);

  trigger.dispatchEvent(new Event('click'));
  root.querySelector('.popover-item').dispatchEvent(new Event('click'));
  const input = root.querySelector('.conv-rename-input');
  expect(document.activeElement).toBe(input);
  input.value = 'new title';
  sidebar.render(store.state);
  expect(input.value).toBe('new title');
  key('Escape', input);
  expect(document.activeElement).toBe(trigger);
  expect(actions).toEqual([]);

  trigger.dispatchEvent(new Event('click'));
  root.querySelector('.popover-item').dispatchEvent(new Event('click'));
  const next = root.querySelector('.conv-rename-input');
  next.value = 'saved title';
  enter(next);
  expect(actions).toEqual([[conv.id, 'saved title']]);
  expect(document.activeElement).toBe(trigger);
}));

test('sidebar updates status for pinned, project, and recent chats without changing the selected chat', () => withDOM(async root => {
  const store = createStore();
  const selected = store.getActiveConversation();
  selected.persisted = true;
  const running = createConversation({ title: 'Latar belakang', pinned: true, persisted: true, running: true });
  const questionChat = createConversation({ title: 'Perlu keputusan', projectId: 'p', persisted: true });
  const queued = createConversation({ title: 'Dalam antrean', persisted: true });
  store.state.projects = [{ id: 'p', name: 'Proyek' }];
  store.state.conversations.push(running, questionChat, queued);

  const tasks = createTaskFeatures({
    store, getPlatform: () => null, getTurns: () => ({
      send: () => false,
      // Stand-in for the turn's folder claim: a running chat holds its folder.
      folderOwner: (conv, cwd = conv.cwd || '~') => store.state.conversations.find(other => other !== conv
        && other.running && (other.cwd || '~') === cwd) ?? null,
    }),
    persistence: { getRepo: () => null, getChatsService: () => null },
    quota: { status: () => ({ state: 'available' }) },
  });
  const sidebar = createSidebar(root, { getConversationStatus: conv => sidebarConversationStatus(conv, tasks.queue) });
  store.subscribe(() => sidebar.render(store.state));
  await tasks.queue.submit(queued, { prompt: 'Mulai pekerjaan' });
  const message = { id: 'ask', role: 'assistant', status: 'done', question: { status: 'pending' } };
  questionChat.messages.push(message);
  tasks.queue.onSettled(questionChat, message);

  const itemFor = conv => root.querySelectorAll('.conv-item').find(item => item.querySelector('.conv-title').textContent === conv.title);
  const pinnedItem = itemFor(running);
  const questionItem = itemFor(questionChat);
  expect(pinnedItem.querySelector('.conv-status').dataset.tone).toBe('running');
  expect(pinnedItem.getAttribute('aria-current')).toBeNull();
  expect(questionItem.querySelector('.conv-status').dataset.tone).toBe('question');
  expect(questionItem.getAttribute('aria-label')).toContain('Butuh jawaban');
  expect(itemFor(queued).getAttribute('aria-label')).toContain('1 pesan mengantre');
  expect(itemFor(selected).getAttribute('aria-current')).toBe('page');
  expect(itemFor(selected).querySelector('.conv-status').hidden).toBe(true);

  await tasks.queue.dismissQuestion(questionChat, message);
  expect(questionItem.querySelector('.conv-status').hidden).toBe(true);
  questionChat.messages.push({ id: 'blocked', role: 'assistant', blocked: { state: 'blocked' } });
  running.running = false;
  store.notify();
  expect(itemFor(questionChat)).toBe(questionItem);
  expect(questionItem.getAttribute('aria-label')).toContain('Terblokir oleh izin');
  expect(pinnedItem.querySelector('.conv-status').hidden).toBe(true);
}));

test('project editor preserves inherited Antigravity remote and prevents duplicate saves', () => withDOM(async root => {
  const response = Promise.withResolvers();
  const calls = [];
  const trigger = document.createElement('button');
  root.append(trigger);
  trigger.focus();
  const editor = createProjectDialog(root, {
    onUpdate(id, payload) { calls.push([id, payload]); return response.promise; },
  });
  editor.open({ project: { id: 'p1', name: 'Project', path: '/project', remote: true }, globalAgent: 'agy' });
  const dialog = root.querySelector('dialog');
  const form = dialog.querySelector('form');
  const remote = dialog.querySelector('.form-checkbox');
  expect(dialog.attrs.get('aria-labelledby')).toBe(dialog.querySelector('h2').id);
  expect(document.activeElement.id).toBe('proj-name');
  expect(remote.disabled).toBe(false);
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(calls).toHaveLength(1);
  expect(calls[0][1].remote).toBe(true);
  expect(dialog.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false);
  response.resolve();
  await waitFor(() => dialog.open, false);
  expect(document.activeElement).toBe(trigger);
}));

test('global defaults dialog focuses its form and saves the selected values', () => withDOM(async root => {
  const calls = [];
  const trigger = document.createElement('button');
  root.append(trigger);
  trigger.focus();
  const settings = createSettingsDialog(root, { async onSaveDefaults(value) { calls.push(value); } });
  settings.open({ storageReady: false });
  expect(document.activeElement.textContent).toBe('Tutup');
  settings.close();
  expect(document.activeElement).toBe(trigger);
  settings.open({ storageReady: true, defaults: { agent: 'codex', permission: 'read-only', cwd: '/work' } });
  expect(document.activeElement.id).toBe('set-agent');
  const dialog = root.querySelector('dialog');
  dialog.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  await waitFor(() => dialog.open, false);
  expect(calls).toEqual([{ agent: 'codex', effort: 'medium', permission: 'read-only', cwd: '/work' }]);
  expect(document.activeElement).toBe(trigger);
}));

test('composer drafts stay with their conversations across selection and persistent ID changes', () => withDOM(root => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  const first = store.getActiveConversation();
  const composer = createComposer(root, {});
  const input = root.querySelector('.composer-textarea');
  composer.render(store.state, first);
  input.value = 'first draft';
  const other = store.addConversation();
  composer.render(store.state, other);
  expect(input.value).toBe('');
  input.value = 'other draft';
  first.id = 'persisted';
  composer.render(store.state, first);
  expect(input.value).toBe('first draft');
  composer.render(store.state, other);
  expect(input.value).toBe('other draft');
}));

test('desktop permission button opens storage after grant and falls back to memory on failure', () => {
  let granted = false;
  let storeAttempts = 0;
  const desktop = {
    fs: {},
    os: { homedir() { storeAttempts++; throw new Error('unavailable'); } },
    permissions: {
      state: async () => granted ? 'granted' : 'prompt',
      request: async () => { granted = true; },
    },
  };
  const window = Object.assign(new EventTarget(), { claude: { use: async () => desktop } });
  return withDOM(async root => {
    await import('../../src/app.js?permission-storage');
    const button = root.querySelector('.btn-permission');
    const send = root.querySelector('.btn-send');
    const input = root.querySelector('.composer-textarea');
    const storage = root.querySelector('.storage-banner');
    await waitFor(() => button.textContent, 'Izinkan StasiunAI menjalankan agen');
    expect(storeAttempts).toBe(0);
    expect(storage.hidden).toBe(true);
    expect(send.disabled).toBe(true);
    input.value = 'Pesan untuk agen';
    input.dispatchEvent(new Event('input'));
    expect(send.disabled).toBe(true);
    button.dispatchEvent(new Event('click'));
    await waitFor(() => send.disabled, false);
    // Storage is retried three times before the memory fallback; model discovery may read home too.
    expect(storeAttempts).toBeGreaterThanOrEqual(3);
    expect(storage.textContent).toContain('memori sementara');
    expect(storage.hidden).toBe(false);
  }, { window, location: new URL('file:///stasiunai/index.html') });
});
