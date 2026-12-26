import { expect, test } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import {
  MAX_ATTACHMENT_BYTES,
  buildPromptWithAttachments,
  readTextAttachment,
  sanitizeAttachmentName,
} from '../../src/ui/attachments.js';
import { createFolderPicker, RECENT_FOLDERS_KEY } from '../../src/ui/folder-picker.js';
import { createMessagesView } from '../../src/ui/messages.js';
import { createProjectDialog } from '../../src/ui/projects.js';
import { createSearchModal } from '../../src/ui/search-modal.js';
import { createSidebar } from '../../src/ui/sidebar.js';
import { EXPANDED_PROJECTS_KEY } from '../../src/ui/sidebar-lists.js';
import { setButtonBusy } from '../../src/ui/spinner.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { waitFor, withDOM } from './dom-fixture.js';

function dispatchKey(key, target = document) {
  return target.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
}

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}

test('search modal opens, navigates results, Enter opens conversation, and Esc closes + restores focus', () => withDOM(async root => {
  const store = createStore();
  store.state.projects = [{ id: 'p1', name: 'Proyek Alpha', path: '/alpha' }];
  const c1 = createConversation({ id: 'c1', title: 'Rencana rilis', projectId: 'p1', updatedAt: 2000 });
  const c2 = createConversation({ id: 'c2', title: 'Bug login', projectId: null, updatedAt: 1000 });
  store.state.conversations = [c1, c2];

  const trigger = document.createElement('button');
  root.append(trigger);
  trigger.focus();

  const opened = [];
  const modal = createSearchModal(root, {
    getState: () => store.state,
    onSelectConversation: (id) => opened.push(id),
  });

  modal.open();
  expect(modal.isOpen()).toBe(true);
  const items = root.querySelectorAll('.search-modal-item');
  expect(items).toHaveLength(2);
  expect(items[0].textContent).toContain('Rencana rilis');
  expect(items[0].textContent).toContain('Proyek Alpha');

  // Escape closes and restores focus to trigger
  const dialog = root.querySelector('.search-modal');
  dispatchKey('Escape', dialog);
  expect(modal.isOpen()).toBe(false);
  expect(document.activeElement).toBe(trigger);

  // Reopen: the clear button appears while typing and resets back to recent chats.
  modal.open();
  const input = root.querySelector('.search-modal-input');
  const clear = root.querySelector('.search-modal-clear');
  expect(clear.hidden).toBe(true);
  input.value = 'rencana';
  input.dispatchEvent(new Event('input'));
  expect(clear.hidden).toBe(false);
  clear.dispatchEvent(new Event('click'));
  expect(input.value).toBe('');
  expect(clear.hidden).toBe(true);
  expect(root.querySelectorAll('.search-modal-item')).toHaveLength(2);

  // ArrowDown to second item, Enter opens it.
  dispatchKey('ArrowDown', dialog);
  expect(root.querySelectorAll('.search-modal-item')[1].className).toContain('is-selected');
  expect(input.getAttribute('aria-activedescendant')).toBe(root.querySelectorAll('.search-modal-item')[1].id);
  dispatchKey('Enter', dialog);
  expect(modal.isOpen()).toBe(false);
  expect(opened).toEqual(['c2']);
}));

test('search modal matches every keyword across titles and messages in memory', () => withDOM(async root => {
  const store = createStore();
  store.state.conversations = [
    createConversation({ id: 'c1', title: 'Rilis Alpha', messages: [{ role: 'user', text: 'catatan beta' }], persisted: true, updatedAt: 2000 }),
    createConversation({ id: 'c2', title: 'Rilis Gamma', messages: [{ role: 'user', text: 'catatan alpha' }], persisted: true, updatedAt: 1000 }),
  ];
  const modal = createSearchModal(root, {
    getState: () => store.state,
    onSelectConversation: () => {},
  });
  modal.open();
  const input = root.querySelector('.search-modal-input');
  input.value = 'alpha beta';
  input.dispatchEvent(new Event('input'));
  await waitFor(
    () => root.querySelectorAll('.search-modal-item').map(el => el.dataset.id).join(','),
    'c1',
  );
  expect(root.querySelector('.search-modal-section').textContent).toBe('Hasil pencarian');

  input.value = 'tidak-ada';
  input.dispatchEvent(new Event('input'));
  await waitFor(() => root.querySelector('.search-modal-status')?.textContent, 'Tidak ada hasil');
}));

test('folder picker lists only directories, hides dotfiles by default, navigates in/out, and selects folder', () => withDOM(async root => {
  const fsTree = {
    '/Users/demo': [
      { name: '.hidden-dir', isDirectory: true, isFile: false, isSymbolicLink: false },
      { name: 'notes.txt', isDirectory: false, isFile: true, isSymbolicLink: false },
      { name: 'Developer', isDirectory: true, isFile: false, isSymbolicLink: false },
      { name: 'Documents', isDirectory: true, isFile: false, isSymbolicLink: false },
    ],
    '/Users/demo/Developer': [
      { name: 'stasiunai', isDirectory: true, isFile: false, isSymbolicLink: false },
      { name: 'README.md', isDirectory: false, isFile: true, isSymbolicLink: false },
    ],
  };

  const fakePlatform = {
    kind: 'fake',
    fs: {
      home: async () => '/Users/demo',
      list: async (path) => {
        if (!fsTree[path]) throw new Error(`Tidak ditemukan: ${path}`);
        return fsTree[path];
      },
    },
  };

  const picked = [];
  const picker = createFolderPicker(root, { getPlatform: () => fakePlatform });
  await picker.open({ initialPath: '/Users/demo', onSelect: (p) => { picked.push(p); } });

  // Only non-hidden directories appear initially
  let entries = root.querySelectorAll('.folder-entry');
  expect(entries.map((e) => e.dataset.name)).toEqual(['Developer', 'Documents']);
  const dialog = root.querySelector('.folder-picker-dialog');
  dispatchKey('ArrowDown', dialog);
  dispatchKey('ArrowDown', dialog);
  expect(entries.map(entry => entry.getAttribute('aria-selected'))).toEqual(['false', 'true']);

  const sort = root.querySelector('.folder-sort');
  sort.value = 'desc';
  sort.dispatchEvent(new Event('change'));
  const thumbnail = root.querySelectorAll('.folder-view-btn').find(btn => btn.textContent === 'Thumbnail');
  thumbnail.dispatchEvent(new Event('click'));
  expect(thumbnail.getAttribute('aria-pressed')).toBe('true');
  expect(root.querySelector('.folder-entry-list').className).toContain('is-thumbnail');
  expect(root.querySelectorAll('.folder-entry').map(entry => [entry.dataset.name, entry.getAttribute('aria-selected')]))
    .toEqual([['Documents', 'true'], ['Developer', 'false']]);
  expect(root.querySelector('.folder-manual-input').value).toBe('/Users/demo');
  sort.value = 'asc';
  sort.dispatchEvent(new Event('change'));

  // Toggle "Tampilkan tersembunyi" reveals .hidden-dir
  const hiddenCheck = root.querySelector('.folder-hidden-check');
  hiddenCheck.checked = true;
  hiddenCheck.dispatchEvent(new Event('change'));
  entries = root.querySelectorAll('.folder-entry');
  expect(entries.map((e) => e.dataset.name)).toEqual(['.hidden-dir', 'Developer', 'Documents']);

  // Click "Developer" navigates into /Users/demo/Developer
  const devEntry = entries.find((e) => e.dataset.name === 'Developer');
  devEntry.dispatchEvent(new Event('click'));
  await waitFor(() => root.querySelectorAll('.folder-entry').map((e) => e.dataset.name).join(','), 'stasiunai');

  // Click "Pilih folder ini" confirms /Users/demo/Developer and stores recent folder
  const crumbs = root.querySelector('.folder-breadcrumbs');
  expect(crumbs.children.map(crumb => crumb.textContent)).toEqual(['/', 'Users', '/', 'demo', '/', 'Developer']);
  root.querySelector('.folder-picker-dialog').querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => picker.isOpen(), false);
  expect(picked).toEqual(['/Users/demo/Developer']);
  expect(JSON.parse(localStorage.getItem(RECENT_FOLDERS_KEY))).toContain('/Users/demo/Developer');
}, { localStorage: memoryStorage() }));

test('folder picker rejects a file typed into the manual path input', () => withDOM(async root => {
  const platform = createFakePlatform({ home: '/projects', files: { '/projects/notes.txt': 'notes' } });
  const picked = [];
  const picker = createFolderPicker(root, { getPlatform: () => platform });
  await picker.open({ onSelect: path => { picked.push(path); } });
  root.querySelector('.folder-manual-input').value = '/projects/notes.txt';
  root.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => root.querySelector('.folder-list-status').className.includes('is-error'), true);
  expect(picked).toEqual([]);
  expect(picker.isOpen()).toBe(true);
}));

test('folder picker creates a child folder and waits for explicit selection', () => withDOM(async root => {
  const platform = createFakePlatform({ home: '/projects' });
  await platform.fs.mkdirp('/projects/existing');
  const picked = [];
  const picker = createFolderPicker(root, { getPlatform: () => platform });
  await picker.open({ onSelect: path => { picked.push(path); } });

  const create = root.querySelector('.folder-create-btn');
  expect(create.disabled).toBe(false);
  create.dispatchEvent(new Event('click'));
  const prompt = root.querySelector('.editor-modal-dialog');
  const form = prompt.querySelector('form');
  const input = prompt.querySelector('input');
  const error = prompt.querySelector('.panel-status-msg');
  const submit = name => {
    input.value = name;
    form.dispatchEvent(new Event('submit', { cancelable: true }));
  };

  submit('../outside');
  await waitFor(() => error.hidden, false);
  expect(await platform.fs.exists('/outside')).toBe(false);
  submit('existing');
  await waitFor(() => error.textContent, 'File atau folder sudah ada.');
  expect(prompt.open).toBe(true);

  submit('Proyek Baru');
  await waitFor(() => prompt.open, false);
  expect(await platform.fs.exists('/projects/Proyek Baru')).toBe(true);
  expect(root.querySelector('.folder-manual-input').value).toBe('/projects/Proyek Baru');
  expect(picked).toEqual([]);

  root.querySelector('.folder-picker-dialog').querySelector('.btn-primary').dispatchEvent(new Event('click'));
  await waitFor(() => picker.isOpen(), false);
  expect(picked).toEqual(['/projects/Proyek Baru']);
}, { localStorage: memoryStorage() }));

test('folder picker opens during home lookup and ignores a lookup after dismissal', () => withDOM(async root => {
  const homeLookups = [];
  const listed = [];
  const platform = {
    fs: {
      home: () => new Promise(resolve => homeLookups.push(resolve)),
      list: async path => {
        listed.push(path);
        return [];
      },
    },
  };
  const picker = createFolderPicker(root, { getPlatform: () => platform });
  const onSelect = () => {};
  const first = picker.open({ onSelect });
  expect(picker.isOpen()).toBe(true);
  expect(root.querySelector('.folder-list-status').textContent).toBe('Memuat…');
  picker.close();

  const second = picker.open({ onSelect });
  homeLookups[1]('/second');
  await second;
  homeLookups[0]('/first');
  await first;
  expect(listed).toEqual(['/second']);

  // Reopening on the same platform reuses cached homeDir without calling fs.home again
  picker.close();
  await picker.open({ onSelect });
  expect(homeLookups).toHaveLength(2);
  expect(root.querySelector('.folder-picker-dialog').getAttribute('closedby')).toBe('any');
}));

test('folder picker keeps exit layout rules outside [open] and separates allow-discrete', async () => {
  const pickersCss = await Bun.file(new URL('../../styles/dialog-pickers.css', import.meta.url)).text();
  const modalsCss = await Bun.file(new URL('../../styles/modals.css', import.meta.url)).text();
  const openBlock = pickersCss.match(/\.folder-picker-dialog\[open\]\s*\{([^}]*)\}/)?.[1] ?? '';
  expect(openBlock).toContain('display: flex');
  expect(openBlock).not.toContain('width:');
  expect(openBlock).not.toContain('flex-direction:');
  expect(openBlock).not.toContain('gap:');
  expect(pickersCss).toContain('.folder-picker-dialog:not([open]) .folder-entry-wrap');
  expect(modalsCss).toContain('transition-behavior: allow-discrete;');
  expect(modalsCss).not.toMatch(/transition:[^;]*allow-discrete/);
  expect(modalsCss).toContain('.stasiun-dialog[open]::backdrop');
});

test('folder picker chunks large directory listings without blocking the main thread', () => withDOM(async root => {
  const manyDirs = Array.from({ length: 130 }, (_, i) => ({
    name: `dir-${String(i).padStart(3, '0')}`,
    isDirectory: true,
    isFile: false,
    isSymbolicLink: false,
  }));
  const platform = {
    fs: {
      home: async () => '/big',
      list: async () => manyDirs,
    },
  };
  const picker = createFolderPicker(root, { getPlatform: () => platform });
  await picker.open({ onSelect: () => {} });
  expect(root.querySelectorAll('.folder-entry').length).toBe(80);
  await waitFor(() => root.querySelectorAll('.folder-entry').length, 130);
}));

test('attachment sanitization strips traversal/special chars, enforces 512 KB limit, and writes under ~/.stasiunai/uploads', async () => {
  expect(sanitizeAttachmentName('../../etc/passwd')).toBe('passwd');
  expect(sanitizeAttachmentName('my file (1)..txt')).toBe('my_file__1__txt');
  expect(sanitizeAttachmentName('...')).toBe('lampiran.txt');

  // Reject > 512 KB
  const oversized = await readTextAttachment({
    name: 'huge.txt',
    size: MAX_ATTACHMENT_BYTES + 1,
    type: 'text/plain',
    text: async () => 'x',
  });
  expect(oversized.ok).toBe(false);
  if (!oversized.ok) expect(oversized.error).toContain('512 KB');

  // Reject binary file
  const binary = await readTextAttachment({
    name: 'image.png',
    size: 120,
    type: 'image/png',
    text: async () => '\0PNG',
  });
  expect(binary.ok).toBe(false);

  // Accept valid text file
  const valid = await readTextAttachment({
    name: '../notes final.md',
    size: 12,
    type: 'text/markdown',
    text: async () => '# Halo dunia',
  });
  expect(valid.ok).toBe(true);
  if (!valid.ok) return;
  expect(valid.attachment.safeName).toBe('notes_final.md');

  // Writes only inside ~/.stasiunai/uploads/<id>/<safeName>
  const dirs = [];
  const written = [];
  const fakePlatform = {
    kind: 'bridge',
    fs: {
      home: async () => '/Users/demo',
      mkdirp: async (p) => { dirs.push(p); },
      writeText: async (p, data) => { written.push([p, data]); },
    },
  };
  const prompt = await buildPromptWithAttachments(fakePlatform, 'Tolong baca', [valid.attachment], false);
  expect(dirs).toHaveLength(1);
  expect(dirs[0]).toMatch(/^\/Users\/demo\/\.stasiunai\/uploads\/[A-Za-z0-9_-]+$/);
  expect(written).toHaveLength(1);
  expect(written[0][0]).toBe(`${dirs[0]}/notes_final.md`);
  expect(written[0][1]).toBe('# Halo dunia');
  expect(prompt).toContain(`Lampiran: ${dirs[0]}/notes_final.md`);
});

test('sidebar groups project conversations under projects without filter mode and persists collapse state', () => withDOM(root => {
  const store = createStore();
  store.state.projects = [{ id: 'p1', name: 'StasiunAI', path: '/work/stasiunai' }];
  const projConv = createConversation({ id: 'cp1', title: 'Chat proyek', projectId: 'p1', updatedAt: 2000, persisted: true });
  const looseConv = createConversation({ id: 'cl1', title: 'Chat umum', projectId: null, updatedAt: 1000, persisted: true });
  store.state.conversations = [projConv, looseConv];
  store.state.activeConversationId = looseConv.id;

  const newChatsInProject = [];
  const sidebar = createSidebar(root, {
    onNewChat: () => {},
    onNewChatInProject: (pid) => newChatsInProject.push(pid),
    onOpenSearch: () => {},
    onSelectConversation: () => {},
    onRenameConversation: () => {},
    onTogglePin: () => {},
    onArchiveConversation: () => {},
    onNewProject: () => {},
    onEditProject: () => {},
    onArchiveProject: () => {},
    onOpenMenu: () => {},
    onCycleTheme: () => {},
    onOpenSettings: () => {},
  });

  sidebar.render(store.state);

  // No "← Semua percakapan" button and no inline search input
  expect(root.querySelector('.project-item-all')).toBeNull();
  expect(root.querySelector('.search-input')).toBeNull();

  // Projects start collapsed on first launch
  const projectConvList = root.querySelector('.project-conv-list');
  expect(projectConvList.hidden).toBe(true);
  expect(projectConvList.textContent).toContain('Chat proyek');
  expect(projectConvList.textContent).not.toContain('Chat umum');

  const recentList = root.querySelector('.recent-conv-list');
  expect(recentList.textContent).toContain('Chat umum');
  expect(recentList.textContent).not.toContain('Chat proyek');

  // Clicking project row expands it and saves state to localStorage; clicking again collapses it
  const projBtn = root.querySelector('.project-item');
  projBtn.dispatchEvent(new Event('click'));
  expect(projectConvList.hidden).toBe(false);
  expect(JSON.parse(localStorage.getItem(EXPANDED_PROJECTS_KEY))).toEqual(['p1']);
  projBtn.dispatchEvent(new Event('click'));
  expect(projectConvList.hidden).toBe(true);
  expect(JSON.parse(localStorage.getItem(EXPANDED_PROJECTS_KEY))).toEqual([]);

  // Clicking hover "+" button creates chat in that project and expands it
  root.querySelector('.project-new-chat-btn').dispatchEvent(new Event('click'));
  expect(projectConvList.hidden).toBe(false);
  expect(newChatsInProject).toEqual(['p1']);
}, { localStorage: memoryStorage() }));

test('spinner renders on async button actions and messages view shows 3-line skeleton while loading', () => withDOM(async root => {
  const btn = document.createElement('button');
  btn.textContent = 'Simpan';
  root.append(btn);
  setButtonBusy(btn, true, 'Menyimpan…');
  expect(btn.disabled).toBe(true);
  expect(btn.querySelector('.ui-spinner')).not.toBeNull();
  expect(btn.textContent).toBe('Menyimpan…');
  setButtonBusy(btn, false);
  expect(btn.disabled).toBe(false);
  expect(btn.querySelector('.ui-spinner')).toBeNull();
  expect(btn.textContent).toBe('Simpan');

  // Project dialog shows spinner while saving
  const pending = Promise.withResolvers();
  const dialogCtrl = createProjectDialog(root, {
    getModelsByAgent: () => ({}),
    onCreate: () => pending.promise,
    onUpdate: async () => {},
  });
  dialogCtrl.open({ project: null, storageReady: true });
  const dialog = root.querySelector('dialog');
  dialog.querySelector('#proj-name')?.setAttribute?.('value', 'Demo');
  const inputs = dialog.querySelectorAll('.form-input');
  inputs[0].value = 'Demo';
  inputs[1].value = '/tmp/demo';
  dialog.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  const submitBtn = dialog.querySelector('.btn-primary');
  expect(submitBtn.disabled).toBe(true);
  expect(submitBtn.querySelector('.ui-spinner')).not.toBeNull();
  pending.resolve();
  await waitFor(() => dialog.open, false);

  // Messages view renders 3-line skeleton while conversation is unloaded
  const msgContainer = document.createElement('section');
  root.append(msgContainer);
  const view = createMessagesView(msgContainer, { onRetry: () => {} });
  const unloaded = createConversation({ id: 'u1', loaded: false });
  view.render(unloaded);
  const skeleton = msgContainer.querySelector('.history-skeleton');
  expect(skeleton).not.toBeNull();
  expect(skeleton.querySelectorAll('.skeleton-line')).toHaveLength(3);
}));
