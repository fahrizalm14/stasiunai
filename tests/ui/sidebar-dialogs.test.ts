import { expect, test } from 'bun:test';
import { createComposer, type ComposerHandlers } from '../../src/ui/composer.js';
import { createPopoverMenu } from '../../src/ui/conv-menu.js';
import { createSettingsDialog } from '../../src/ui/gate.js';
import { createProjectDialog, type ProjectDialogHandlers, type ProjectPayload } from '../../src/ui/projects.js';
import { createSidebar, type SidebarHandlers } from '../../src/ui/sidebar.js';
import { createConversation, createStore, type ChatMessage, type Conversation, type Project } from '../../src/ui/state.js';
import { createTaskFeatures, type TaskFeaturesDeps } from '../../src/ui/task-wiring.js';
import { sidebarConversationStatus } from '../../src/ui/task-panel.js';
import type { PermissionBlock } from '../../src/core/permission-block.js';
import { enter, requireAll, requireElement, requireItem, waitFor, withDOM } from './dom-fixture.js';
import { importModule } from './import-module.js';
import { chatMessage, partial } from './partial-fixtures.js';

function key(keyName: string, target: EventTarget = document) {
  return target.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: keyName }));
}

test('project actions stay distinct and only an internal chat drag can move a conversation', () => withDOM(root => {
  const store = createStore();
  const conv = store.getActiveConversation();
  conv.persisted = true;
  store.state.projects = [partial<Project>({ id: 'pa', name: 'A' }), partial<Project>({ id: 'pb', name: 'B' })];
  const calls: string[][] = [];
  const sidebar = createSidebar(root, partial<SidebarHandlers>({
    onNewChatInProject: id => { calls.push(['new', id]); },
    onOpenMenu: () => { calls.push(['menu']); },
    onMoveConversation: (id, projectId) => {
      calls.push(['move', id, projectId]);
      conv.projectId = projectId;
      sidebar.render(store.state);
    },
  }));
  sidebar.render(store.state);
  const [first, second] = requireAll(root, '.project-row');
  if (!first || !second) throw new Error('Expected two project rows');
  const lists = () => requireAll(root, '.project-conv-list');
  requireElement(first, '.project-new-chat-btn').dispatchEvent(new Event('click'));
  requireElement(first, '.project-menu-btn').dispatchEvent(new Event('click'));
  expect(first.querySelector('.item-menu-btn')).toBeNull();
  expect(calls).toEqual([['new', 'pa'], ['menu']]);

  const select = requireElement(root, '.conv-item');
  const dataTransfer = { types: [] as string[], setData(type: string) { this.types.push(type); } };
  const drag = (target: EventTarget, type: string) => target.dispatchEvent(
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
  const firstList = lists()[0];
  const secondList = lists()[1];
  if (!firstList || !secondList) throw new Error('Expected two project chat lists');
  expect(drag(firstList, 'dragover')).toBe(false);
  expect(first.className).toContain('is-drop-target');
  drag(firstList, 'dragleave');
  expect(first.className).not.toContain('is-drop-target');
  expect(drag(second, 'dragover')).toBe(false);
  expect(drag(second, 'drop')).toBe(false);
  expect(second.className).not.toContain('is-drop-target');
  expect(secondList.contains(select)).toBe(true);
  drag(select, 'dragstart');
  expect(drag(second, 'drop')).toBe(true);
  expect(calls).toEqual([['new', 'pa'], ['menu'], ['move', conv.id, 'pb']]);
}));

test('sidebar menu and inline rename retain keyboard focus during a background render', () => withDOM(root => {
  const store = createStore();
  const conv = store.getActiveConversation();
  conv.persisted = true;
  conv.title = '<img src=x>';
  const actions: [string, string][] = [];
  const popover = createPopoverMenu(root);
  const sidebarMount = document.createElement('aside');
  root.append(sidebarMount);
  const sidebar = createSidebar(sidebarMount, partial<SidebarHandlers>({
    onOpenMenu: popover.open,
    onRenameConversation: (id, title) => { actions.push([id, title]); },
  }));
  sidebar.render(store.state);
  const trigger = requireElement(root, '.item-menu-btn');
  expect(requireElement(root, '.conv-title').textContent).toBe('<img src=x>');
  trigger.focus();
  trigger.dispatchEvent(new Event('click'));
  const first = requireElement(root, '.popover-item');
  expect(document.activeElement).toBe(first);
  expect(trigger.attrs.get('aria-expanded')).toBe('true');
  conv.running = true;
  sidebar.render(store.state);
  expect(requireElement(root, '.item-menu-btn')).toBe(trigger);
  key('ArrowDown');
  expect(document.activeElement?.textContent).toBe('Sematkan');
  key('Escape');
  expect(document.activeElement).toBe(trigger);
  expect(trigger.attrs.get('aria-expanded')).toBe('false');

  trigger.dispatchEvent(new Event('click'));
  document.dispatchEvent(new Event('pointerdown'));
  expect(requireElement(root, '.popover-menu').hidden).toBe(true);

  trigger.dispatchEvent(new Event('click'));
  requireElement(root, '.popover-item').dispatchEvent(new Event('click'));
  const input = requireElement(root, '.conv-rename-input');
  expect(document.activeElement).toBe(input);
  input.value = 'new title';
  sidebar.render(store.state);
  expect(input.value).toBe('new title');
  key('Escape', input);
  expect(document.activeElement).toBe(trigger);
  expect(actions).toEqual([]);

  trigger.dispatchEvent(new Event('click'));
  requireElement(root, '.popover-item').dispatchEvent(new Event('click'));
  const next = requireElement(root, '.conv-rename-input');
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
  store.state.projects = [partial<Project>({ id: 'p', name: 'Proyek' })];
  store.state.conversations.push(running, questionChat, queued);

  const tasks = createTaskFeatures({
    store, getPlatform: () => null,
    getTurns: () => partial<ReturnType<TaskFeaturesDeps['getTurns']>>({
      send: () => false,
      // Stand-in for the turn's folder claim: a running chat holds its folder.
      folderOwner: (conv, cwd = conv.cwd || '~') => store.state.conversations.find(other => other !== conv
        && other.running && (other.cwd || '~') === cwd) ?? null,
    }),
    persistence: partial<TaskFeaturesDeps['persistence']>({ getRepo: () => null, getChatsService: () => null }),
    quota: partial<TaskFeaturesDeps['quota']>({ status: () => partial<ReturnType<TaskFeaturesDeps['quota']['status']>>({ state: 'available' }) }),
  });
  const sidebar = createSidebar(root, partial<SidebarHandlers>({ getConversationStatus: conv => sidebarConversationStatus(conv, tasks.queue) }));
  store.subscribe(() => sidebar.render(store.state));
  await tasks.queue.submit(queued, { prompt: 'Mulai pekerjaan' });
  const message = chatMessage({
    id: 'ask', role: 'assistant', status: 'done',
    question: partial<NonNullable<ChatMessage['question']>>({ status: 'pending' }),
  });
  questionChat.messages.push(message);
  tasks.queue.onSettled(questionChat, message);

  const itemFor = (conv: Conversation) => requireItem(
    requireAll(root, '.conv-item'),
    item => requireElement(item, '.conv-title').textContent === conv.title,
    `conv item ${conv.title}`,
  );
  const pinnedItem = itemFor(running);
  const questionItem = itemFor(questionChat);
  expect(requireElement(pinnedItem, '.conv-status').dataset.tone).toBe('running');
  expect(pinnedItem.getAttribute('aria-current')).toBeNull();
  expect(requireElement(questionItem, '.conv-status').dataset.tone).toBe('question');
  expect(questionItem.getAttribute('aria-label')).toContain('Butuh jawaban');
  expect(itemFor(queued).getAttribute('aria-label')).toContain('1 pesan mengantre');
  expect(itemFor(selected).getAttribute('aria-current')).toBe('page');
  expect(requireElement(itemFor(selected), '.conv-status').hidden).toBe(true);

  await tasks.queue.dismissQuestion(questionChat, message);
  expect(requireElement(questionItem, '.conv-status').hidden).toBe(true);
  questionChat.messages.push(chatMessage({ id: 'blocked', role: 'assistant', blocked: partial<PermissionBlock>({ state: 'blocked' }) }));
  running.running = false;
  store.notify();
  expect(itemFor(questionChat)).toBe(questionItem);
  expect(questionItem.getAttribute('aria-label')).toContain('Terblokir oleh izin');
  expect(requireElement(pinnedItem, '.conv-status').hidden).toBe(true);
}));

test('project editor prevents duplicate saves', () => withDOM(async root => {
  const response = Promise.withResolvers<void>();
  const calls: [string, ProjectPayload][] = [];
  const trigger = document.createElement('button');
  root.append(trigger);
  trigger.focus();
  const editor = createProjectDialog(root, partial<ProjectDialogHandlers>({
    onUpdate(id, payload) { calls.push([id, payload]); return response.promise; },
  }));
  editor.open({ project: partial<Project>({ id: 'p1', name: 'Project', path: '/project' }), globalAgent: 'agy' });
  const dialog = requireElement(root, 'dialog');
  const form = requireElement(dialog, 'form');
  expect(dialog.attrs.get('aria-labelledby')).toBe(requireElement(dialog, 'h2').id);
  expect(document.activeElement?.id).toBe('proj-name');
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(calls).toHaveLength(1);
  expect(dialog.dispatchEvent(new Event('cancel', { cancelable: true }))).toBe(false);
  response.resolve();
  await waitFor(() => dialog.open, false);
  expect(document.activeElement).toBe(trigger);
}));

test('project editor closes after a delete succeeds and stays open with the error when it fails', () => withDOM(async root => {
  const deletes: string[] = [];
  let failure: Error | null = new Error('Tunggu tugas chat proyek selesai.');
  const editor = createProjectDialog(root, partial<ProjectDialogHandlers>({
    async onDelete(id) { deletes.push(id); if (failure) throw failure; },
  }));
  editor.open({ project: partial<Project>({ id: 'p1', name: 'Project', path: '/project', internalPath: '/internal/p1' }) });
  const dialog = requireElement(root, 'dialog');
  const button = requireElement(dialog, '.project-delete-btn') as HTMLButtonElement;
  button.dispatchEvent(new Event('click'));
  expect(deletes).toEqual([]);
  button.dispatchEvent(new Event('click'));
  await waitFor(() => button.disabled, false);
  expect(deletes).toEqual(['p1']);
  expect(dialog.open).toBe(true);
  expect(dialog.textContent).toContain('Tunggu tugas chat proyek selesai.');
  failure = null;
  button.dispatchEvent(new Event('click'));
  await waitFor(() => dialog.open, false);
  expect(deletes).toEqual(['p1', 'p1']);
}));

test('project creation asks before expanding to a Git root and saves the chosen folder order', () => withDOM(async root => {
  const calls: ProjectPayload[] = [];
  const picks = ['/web/src', '/api'];
  const editor = createProjectDialog(root, partial<ProjectDialogHandlers>({
    onBrowseFolder(_current, onPicked) { const path = picks.shift(); if (path) onPicked(path); },
    async onCreate(payload) { calls.push(payload); },
    folders: {
      async list() { return []; },
      async inspect(path) {
        return { canonicalPath: path, root: path.startsWith('/web') ? '/web' : '', branch: 'main' };
      },
      async openWorkspace() {},
      async add() { throw new Error('Draft folders must be saved with the project'); },
      async change() { throw new Error('Draft folders must be saved with the project'); },
    },
  }));
  editor.open();
  const dialog = requireElement(root, 'dialog');
  const name = requireItem(requireAll(dialog, 'input'), item => item.id === 'proj-name', 'project name');
  name.value = 'Proyek';
  const click = (label: string) => {
    const button = requireItem(requireAll(dialog, 'button'), item => item.textContent?.trim() === label, label);
    button.dispatchEvent(new Event('click'));
  };
  click('Tambah folder lokal');
  await waitFor(() => dialog.textContent?.includes('Root repository: /web'), true);
  requireElement(dialog, 'form').dispatchEvent(new Event('submit', { cancelable: true }));
  expect(calls).toEqual([]);
  expect(dialog.textContent).toContain('Pilih dulu root repository');
  click('Gunakan root repository');
  await waitFor(() => dialog.textContent?.includes('webUtama'), true);
  click('Tambah folder lokal');
  await waitFor(() => dialog.textContent?.includes('/api'), true);
  click('Jadikan utama');
  await waitFor(() => dialog.textContent?.includes('apiUtama'), true);
  requireElement(dialog, 'form').dispatchEvent(new Event('submit', { cancelable: true }));
  expect(calls).toMatchObject([{ name: 'Proyek', path: '/api', additionalFolders: ['/web'] }]);
}));

test('project dialog supports Clone URL with preview/retry and GitHub CLI recheck flow', () => withDOM(async root => {
  const added: string[] = [];
  let ghReady = false;
  let cloneAttempts = 0;
  const editor = createProjectDialog(root, partial<ProjectDialogHandlers>({
    onBrowseFolder(_current, onPicked) { onPicked('/Users/dev/work'); },
    async onCreate() {},
    async onUpdate() {},
    folders: {
      async list() { return []; },
      async inspect(path) { return { canonicalPath: path, root: path, branch: 'main' }; },
      async openWorkspace() {},
      async add(_id, path) { added.push(path); return path; },
      async change() { return ''; },
      async checkCloneTools() {
        return ghReady
          ? { gitAvailable: true, gh: { state: 'ready', protocol: 'ssh', owners: ['acme'] } }
          : { gitAvailable: true, gh: { state: 'not-auth', message: 'GitHub CLI (gh) belum login. Jalankan `gh auth login` di terminal lalu klik Periksa lagi.' } };
      },
      async listGitHubRepos() {
        return {
          repos: [{ nameWithOwner: 'acme/web', url: 'https://github.com/acme/web', sshUrl: 'git@github.com:acme/web.git', isPrivate: true }],
          truncated: false,
          limit: 50,
        };
      },
      async cloneRepo(req) {
        cloneAttempts += 1;
        if (cloneAttempts === 1) throw new Error('Koneksi terputus.');
        return { path: `${req.parentDir}/${req.dirName}`, canonicalPath: `${req.parentDir}/${req.dirName}`, root: `${req.parentDir}/${req.dirName}`, branch: 'main' };
      },
    },
  }));
  editor.open({ project: partial<Project>({ id: 'p1', name: 'Proyek', path: '' }) });
  const dialog = requireElement(root, 'dialog');
  const click = (label: string) => {
    const button = requireItem(requireAll(dialog, 'button'), item => item.textContent?.trim() === label, label);
    button.dispatchEvent(new Event('click'));
  };

  click('Pilih dari GitHub');
  await waitFor(() => dialog.textContent?.includes('gh auth login'), true);
  ghReady = true;
  click('Periksa lagi');
  await waitFor(() => dialog.textContent?.includes('acme/webPrivat'), true);
  click('Pilih');

  const urlInput = requireItem(requireAll(dialog, 'input'), item => item.id === 'proj-clone-url', 'clone url');
  const parentInput = requireItem(requireAll(dialog, 'input'), item => item.id === 'proj-clone-parent', 'clone parent');
  expect(urlInput.value).toBe('git@github.com:acme/web.git');
  parentInput.value = '/Users/dev/work';
  parentInput.dispatchEvent(new Event('input'));
  await waitFor(() => dialog.textContent?.includes('Lokasi akhir: /Users/dev/work/web'), true);

  click('Mulai clone');
  await waitFor(() => dialog.textContent?.includes('Koneksi terputus.'), true);
  expect(added).toEqual([]);

  click('Coba lagi');
  await waitFor(() => added.length, 1);
  expect(added).toEqual(['/Users/dev/work/web']);
}));

test('global defaults dialog focuses its form and saves the selected values', () => withDOM(async root => {
  const calls: unknown[] = [];
  const trigger = document.createElement('button');
  root.append(trigger);
  trigger.focus();
  const settings = createSettingsDialog(root, { async onSaveDefaults(value) { calls.push(value); } });
  settings.open({ storageReady: false });
  expect(document.activeElement?.textContent).toBe('Tutup');
  settings.close();
  expect(document.activeElement).toBe(trigger);
  settings.open({ storageReady: true, defaults: { agent: 'codex', permission: 'read-only', cwd: '/work' } });
  expect(document.activeElement?.id).toBe('set-agent');
  const dialog = requireElement(root, 'dialog');
  requireElement(dialog, 'form').dispatchEvent(new Event('submit', { cancelable: true }));
  await waitFor(() => dialog.open, false);
  expect(calls).toEqual([{ agent: 'codex', effort: 'medium', permission: 'read-only', cwd: '/work' }]);
  expect(document.activeElement).toBe(trigger);
}));

test('composer drafts stay with their conversations across selection and persistent ID changes', () => withDOM(root => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  const first = store.getActiveConversation();
  const composer = createComposer(root, partial<ComposerHandlers>({}));
  const input = requireElement(root, '.composer-textarea');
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
    await importModule<unknown>('../../src/app.js?permission-storage');
    const button = requireElement(root, '.btn-permission');
    const send = requireElement(root, '.btn-send');
    const input = requireElement(root, '.composer-textarea');
    const storage = requireElement(root, '.storage-banner');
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
