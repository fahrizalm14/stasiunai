import { test, expect } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import { openComposerAddMenu } from '../../src/ui/composer-add-menu.js';
import { createSidebar } from '../../src/ui/sidebar.js';
import { createStore, createConversation } from '../../src/ui/state.js';
import { mountExtensions } from '../../src/ui/extensions.js';
import { withDOM, waitFor } from './dom-fixture.js';
import { appProjectFolder } from '../../src/core/cli-skills.js';

function setup(main, options = {}) {
  const platform = createFakePlatform({ home: '/home' });
  const settings = new Map();
  const repo = { getSetting: async (key, fallback) => settings.get(key) ?? fallback,
    setSetting: async (key, value) => settings.set(key, value) };
  const conv = { id: 'draft' };
  const appendNode = (parent, cls) => {
    const node = document.createElement('div');
    node.className = cls;
    parent.append(node);
    return node;
  };
  const sidebar = main.querySelector('.sidebar-actions') ?? appendNode(main, 'sidebar-actions');
  const composer = appendNode(main, 'composer-context');
  const draft = appendNode(main, 'composer-draft-controls');
  appendNode(draft, 'composer-textarea');
  const notes = [];
  let items;
  const popover = { openMenu: opts => { items = opts.items; } };
  const location = (name, scope = main.querySelector('.ext-page')) => {
    scope.querySelector('.ext-location-trigger').onclick();
    return items.find(i => i.label === name);
  };
  const add = label => {
    main.querySelector('.ext-page').querySelector('.btn-primary').onclick();
    return items.find(i => i.label === label).onSelect();
  };
  const sync = mountExtensions({ onPageChange: options.onPageChange, popover, rightPanel: options.rightPanel, pickFolder: options.pickFolder, sidebar: main, main, composer: main, closeDrawer() {}, notify: msg => notes.push(msg),
    persist: async c => { c.id = 'saved'; c.persisted = true; },
    context: () => ({ repo, conv, platform, folder: '/home', ...options }) });
  const rowMenu = name => {
    main.querySelector('.ext-page').querySelectorAll('.panel-icon-btn')
      .find(b => b.getAttribute('aria-label') === 'Opsi ' + name).onclick();
    return items;
  };
  return { add, location, rowMenu, sync, sidebar, composer, notes, platform, settings, page: main.querySelector('.ext-page'),
    menu: main.querySelector('.ext-menu'), editor: main.querySelector('.ext-editor') };
}

test('sidebar editor locks bundled skill and saves an authored skill to the global directory', () => withDOM(async main => {
  const { add, sidebar, page, editor, platform, notes } = setup(main);
  await sidebar.children[0].onclick();
  expect(page.hidden).toBe(false);
  const find = (node, text) => node.querySelectorAll('button').find(b => b.textContent === text);
  await page.querySelector('.ext-entry').onclick();
  expect(editor.querySelector('textarea').readOnly).toBe(true);
  expect(find(editor, 'Hapus')).toBeUndefined();
  editor.close();
  await add('Buat skill');
  const name = editor.querySelector('input');
  name.value = 'demo';
  editor.querySelectorAll('input')[1].value = 'contoh';
  const area = editor.querySelector('textarea');
  area.value = 'Baca data';
  await find(editor, 'Simpan skill').onclick();
  expect(notes).toContain('Perubahan tersimpan di Global.');
  expect(await platform.fs.readText('/home/.stasiunai/skills/demo/SKILL.md')).toContain('Baca data');
  expect(page.textContent).toContain('demo');
}));

test('composer offers slash commands and skill mentions only at the start of the draft', () => withDOM(async main => {
  const { menu } = setup(main);
  const textarea = main.querySelector('.composer-textarea');
  textarea.setRangeText = (replacement, start, end) => {
    textarea.value = textarea.value.slice(0, start) + replacement + textarea.value.slice(end);
    textarea.selectionStart = textarea.selectionEnd = start + replacement.length;
  };
  function type(value) {
    textarea.value = value;
    textarea.selectionStart = textarea.selectionEnd = value.length;
    textarea.dispatchEvent(new Event('input'));
  }
  type('/');
  expect(menu.hidden).toBe(false);
  expect(menu.textContent).toContain('/btw');
  menu.children.find(row => row.textContent.startsWith('/skill')).onclick();
  expect(textarea.value).toBe('/skill ');
  await waitFor(() => !menu.hidden, true);
  menu.children.find(row => row.textContent.startsWith('stasiunai-create-skills')).onclick();
  expect(textarea.value).toBe('/skill stasiunai-create-skills ');

  type('$');
  await waitFor(() => !menu.hidden, true);
  expect(menu.textContent).toContain('stasiunai-create-skills');
  type('Tolong pakai $');
  expect(menu.hidden).toBe(true);
}));

test('composer switch follows stored chat ID and leaves global default intact', () => withDOM(async main => {
  const { sync, composer, menu, settings } = setup(main);
  expect(composer.children.length).toBe(0);
  await sync.open('Skills');
  const toggle = menu.querySelector('.ext-card').querySelector('input');
  toggle.checked = false;
  await toggle.onchange();
  expect([...settings.keys()][0]).toStartWith('ext.chat.saved.');
  await sync.open('Skills');
  expect(menu.querySelector('.ext-card').querySelector('input').checked).toBe(false);
}));

test('chat proposal previews the saved text before applying the replacement', () => withDOM(async main => {
  const { platform, editor } = setup(main);
  const dir = '/home/.stasiunai/skills/review';
  const before = '---\nname: review\ndescription: tinjau\n---\nLama';
  await platform.fs.mkdirp(dir);
  await platform.fs.writeText(dir + '/SKILL.md', before);
  const text = before.replace('Lama', 'Baru');
  main.dispatchEvent(new CustomEvent('review-skill', { detail: { name: 'review', text } }));
  await waitFor(() => editor.open, true);
  expect(editor.querySelector('pre').textContent).toContain('-Lama');
  expect(await platform.fs.readText(dir + '/SKILL.md')).toBe(before);
  await editor.querySelectorAll('button').find(b => b.textContent === 'Perbarui skill').onclick();
  expect(await platform.fs.readText(dir + '/SKILL.md')).toBe(text);
}));

test('MCP sidebar writes only the HTTP endpoint and keeps a new server off', () => withDOM(async main => {
  const { add, sidebar, page, editor, platform, settings } = setup(main);
  await sidebar.children[0].onclick();
  await add('Konektor MCP');
  const [name, url, bearer] = editor.querySelectorAll('input');
  name.value = 'test';
  url.value = 'https://example.org/mcp';
  bearer.value = 'local-only';
  await editor.querySelectorAll('button').find(b => b.textContent === 'Simpan MCP').onclick();
  expect(JSON.parse(await platform.fs.readText('/home/.stasiunai/mcp.json'))).toEqual({
    mcpServers: { test: { type: 'http', url: url.value } },
  });
  expect([...settings.values()].some(v => v?.bearer === 'local-only')).toBe(true);
  expect(page.querySelector('.ext-card').textContent).toContain('Belum diizinkan');
}));

test('select another project from a global chat and save skill without changing chat folder', () => withDOM(async main => {
  const { add, location, sidebar, editor, platform } = setup(main, { projects: [{ name: 'Studio', path: '/studio' }] });
  await platform.fs.mkdirp('/studio');
  await sidebar.children[0].onclick();
  await add('Buat skill');
  expect(editor.querySelector('select')).toBeNull();
  await location('Studio', editor).onSelect();
  await waitFor(() => location('Studio', editor).checked, true);
  const studio = appProjectFolder('/studio');
  expect(editor.querySelector('.ext-location-path').textContent).toBe('~/' + studio + '/skills/');
  const [name, description] = editor.querySelectorAll('input');
  name.value = 'demo';
  description.value = 'Saat meninjau kode';
  editor.querySelector('textarea').value = 'Baca kode';
  await editor.querySelector('.btn-primary').onclick();
  expect(await platform.fs.exists('/home/' + studio + '/skills/demo/SKILL.md')).toBe(true);
  expect(await platform.fs.exists('/studio/.stasiunai')).toBe(false);
  expect(await platform.fs.exists('/home/.stasiunai/skills/demo/SKILL.md')).toBe(false);
  expect(location('Studio').checked).toBe(true);
}));

test('folder picker targets MCP in a standalone folder without registering a project', () => withDOM(async main => {
  const { add, location, sidebar, editor, platform } = setup(main, { pickFolder: (_, select) => select('/folder') });
  await platform.fs.mkdirp('/folder');
  await sidebar.children[0].onclick();
  location('Pilih folder…').onSelect();
  await waitFor(() => location('folder')?.checked, true);
  await add('Konektor MCP');
  expect(location('folder', editor).checked).toBe(true);
  const [name, url] = editor.querySelectorAll('input');
  name.value = 'demo';
  url.value = 'https://example.org/mcp';
  await editor.querySelector('.btn-primary').onclick();
  expect(await platform.fs.exists('/home/' + appProjectFolder('/folder') + '/mcp.json')).toBe(true);
  expect(await platform.fs.exists('/folder/.stasiunai')).toBe(false);
  expect(await platform.fs.exists('/home/.stasiunai/mcp.json')).toBe(false);
}));

test('plus menu exposes both chat choices without dedicated composer buttons', () => {
  const opened = [];
  const popover = { openMenu({ items }) {
    for (const name of ['Skills', 'MCP']) items.find(i => i.label === name).onSelect();
  } };
  openComposerAddMenu(popover, {}, {}, {}, {}, { onExtensions: kind => opened.push(kind) });
  expect(opened).toEqual(['Skills', 'MCP']);
});

test('active project is preselected, switching to Global loads built-ins', () => withDOM(async main => {
  const { location, sidebar, page, platform } = setup(main, { folder: '/work', projects: [{ name: 'Studio', path: '/work' }] });
  await platform.fs.mkdirp('/work');
  await sidebar.children[0].onclick();
  expect(page.querySelector('select')).toBeNull();
  expect(page.querySelector('.ext-location-trigger').textContent).toBe('Studio');
  expect(location('Studio').checked).toBe(true);
  await location('Global').onSelect();
  expect(location('Global').checked).toBe(true);
  expect(location('Studio').checked).toBe(false);
  expect(page.textContent).toContain('stasiunai-create-skills');
}));

test('single Plugin entry temporarily hides the open workspace panel', () => withDOM(async main => {
  const calls = [];
  const rightPanel = { isOpen: () => true, setOpen: (...args) => calls.push(args) };
  const { sidebar, sync, page } = setup(main, { rightPanel });
  expect(sidebar.children.length).toBe(1);
  expect(sidebar.textContent).toBe('Plugin');
  await sidebar.children[0].onclick();
  await sidebar.children[0].onclick();
  expect(page.hidden).toBe(false);
  sync.close();
  expect(calls).toEqual([[false, false], [true, false]]);
}));

test('returning to the same chat exits Plugin and cancels pending navigation', () => withDOM(async main => {
  const changes = [];
  const conv = { id: 'current' };
  const { sidebar, sync, page } = setup(main, { conv, onPageChange: open => changes.push(open) });
  const plugin = sidebar.children[0];
  await plugin.onclick();
  expect(plugin.getAttribute('aria-current')).toBe('page');
  sync(conv);
  expect(page.hidden).toBe(false);
  sync.close();
  sync(conv);
  expect(page.hidden).toBe(true);
  expect(plugin.getAttribute('aria-current')).toBeNull();
  const loading = plugin.onclick();
  sync.close();
  await loading;
  expect(page.hidden).toBe(true);
  expect(changes).toEqual([true, false, true, false]);
  await plugin.onclick();
  sync({ id: 'other' });
  expect(page.hidden).toBe(true);
  expect(changes).toEqual([true, false, true, false, true, false]);
}));

test('Plugin is the only current sidebar page from click through catalog load and refresh', () => withDOM(async main => {
  const { state } = createStore();
  const conv = createConversation({ id: 'chat', title: 'Chat', persisted: true, projectId: 'p' });
  state.projects = [{ id: 'p', name: 'Project' }];
  state.conversations = [conv];
  state.activeConversationId = conv.id;
  const sidebar = createSidebar(main, {
    onSelectConversation(id) {
      expect(id).toBe(conv.id);
      sync.close();
    },
  });
  sidebar.render(state);
  const { sync, page } = setup(main, { conv, onPageChange: sidebar.setPluginOpen });
  const plugin = main.querySelector('.sidebar-actions').children.at(-1);
  const chat = main.querySelector('.conv-item');
  expect(chat.getAttribute('aria-current')).toBe('page');
  const loading = plugin.onclick();
  function checkSelection() {
    expect(plugin.getAttribute('aria-current')).toBe('page');
    expect(chat.getAttribute('aria-current')).toBeNull();
    expect(main.querySelectorAll('.is-active')).toHaveLength(0);
  }
  checkSelection();
  await loading;
  sidebar.render(state);
  checkSelection();
  chat.dispatchEvent(new Event('click'));
  expect(page.hidden).toBe(true);
  expect(plugin.getAttribute('aria-current')).toBeNull();
  expect(chat.getAttribute('aria-current')).toBe('page');
}));

test('MCP tool list renders names and descriptions as text and reports failures', () => withDOM(async main => {
  const { renderTools } = await import('../../src/ui/extension-tools.js');
  const box = document.createElement('div');
  main.append(box);
  renderTools(box, { state: 'ok', tools: [{ name: 'list_leads', description: '<b>Daftar</b> lead' }], at: 1 });
  expect(box.dataset.state).toBe('ok');
  expect(box.textContent).toContain('1 alat tersedia');
  expect(box.querySelector('.ext-tool-name').textContent).toBe('list_leads');
  expect(box.querySelector('.ext-tool-desc').textContent).toBe('<b>Daftar</b> lead');
  renderTools(box, { state: 'error' });
  expect(box.querySelector('.ext-tools-list')).toBeNull();
  expect(box.textContent).toContain('Koneksi gagal');
}));

test('composer popover uses styled switches and keeps the chat search', () => withDOM(async main => {
  const { sync, menu } = setup(main);
  await sync.open('Skills');
  expect(menu.querySelector('.ext-menu-title').textContent).toBe('Skills');
  expect(menu.querySelector('.ext-card').querySelector('input').className).toContain('ext-switch');
  expect(menu.querySelector('.ext-menu-manage').textContent).toBe('Kelola plugin');
}));

test('Semua lokasi lists Global and every project in their own sections', () => withDOM(async main => {
  const projects = [{ name: 'Studio', path: '/studio' }, { name: 'Toko', path: '/toko' }];
  const { location, sidebar, platform } = setup(main, { projects });
  for (const root of ['/studio', '/toko']) await platform.fs.mkdirp(root);
  const write = async (dir, name) => {
    await platform.fs.mkdirp(dir + '/' + name);
    await platform.fs.writeText(dir + '/' + name + '/SKILL.md', '---\nname: ' + name + '\ndescription: d\n---\nIsi');
  };
  await write('/home/.stasiunai/skills', 'umum');
  await write('/home/' + appProjectFolder('/studio') + '/skills', 'studio-skill');
  await write('/home/' + appProjectFolder('/toko') + '/skills', 'toko-skill');
  await sidebar.children[0].onclick();
  await location('Semua lokasi').onSelect();
  const page = main.querySelector('.ext-page');
  await waitFor(() => page.querySelectorAll('.ext-section').length, 4);
  const sections = page.querySelectorAll('.ext-section').map(s => s.textContent);
  expect(sections[0]).toContain('Global');
  expect(sections[0]).toContain('umum');
  expect(sections[1]).toContain('Studio');
  expect(sections[1]).toContain('studio-skill');
  expect(sections[1]).not.toContain('toko-skill');
  expect(sections[2]).toContain('toko-skill');
  expect(page.querySelector('.ext-location-trigger').textContent).toBe('Semua lokasi');
  const editor = main.querySelector('.ext-editor');
  const entry = page.querySelectorAll('.ext-entry').find(e => e.textContent.includes('toko-skill'));
  await entry.onclick();
  await waitFor(() => editor.open, true);
  expect(editor.querySelector('.ext-location-path').textContent).toBe('~/' + appProjectFolder('/toko') + '/skills/');
  const area = editor.querySelector('textarea');
  area.value = area.value.replace('Isi', 'Baru');
  await editor.querySelectorAll('button').find(b => b.textContent === 'Perbarui skill').onclick();
  expect(await platform.fs.readText('/home/' + appProjectFolder('/toko') + '/skills/toko-skill/SKILL.md')).toContain('Baru');
  await waitFor(() => page.querySelector('.ext-location-trigger').textContent, 'Semua lokasi');
}));

test('row menu deletes user skills and MCP servers after confirmation, never bundled ones', () => withDOM(async main => {
  const { rowMenu, sidebar, page, platform, settings, notes } = setup(main);
  const base = '/home/.stasiunai';
  await platform.fs.mkdirp(base + '/skills/demo');
  await platform.fs.writeText(base + '/skills/demo/SKILL.md', '---\nname: demo\ndescription: d\n---\nIsi');
  await platform.fs.writeText(base + '/mcp.json', JSON.stringify({ mcpServers: {
    crm: { type: 'http', url: 'https://example.org/mcp' }, docs: { type: 'http', url: 'https://example.com/mcp' } } }));
  const authKey = 'ext.auth.' + JSON.stringify([base, 'MCP', 'crm', 'https://example.org/mcp']);
  settings.set(authKey, { bearer: 'local-only' });
  await sidebar.children[0].onclick();
  for (const name of ['stasiunai-create-skills', 'stasiunai-guide']) {
    expect(rowMenu(name).some(i => i.label === 'Hapus')).toBe(false);
  }
  const remove = async (name, answer) => {
    const done = rowMenu(name).find(i => i.label === 'Hapus').onSelect();
    const dialog = main.querySelector('.panel-confirm-dialog');
    expect(dialog.textContent).toContain('Hapus ' + name + ' dari Global?');
    // The DOM fixture has no returnValue or onclose support on dialogs.
    dialog.close = value => { dialog.returnValue = value ?? ''; dialog.onclose(); };
    dialog.querySelectorAll('button').find(b => b.textContent === answer).onclick();
    await done;
  };
  await remove('demo', 'Batal');
  expect(await platform.fs.exists(base + '/skills/demo/SKILL.md')).toBe(true);
  await remove('demo', 'Hapus');
  expect(await platform.fs.exists(base + '/skills/demo/SKILL.md')).toBe(false);
  await remove('crm', 'Hapus');
  expect(Object.keys(JSON.parse(await platform.fs.readText(base + '/mcp.json')).mcpServers)).toEqual(['docs']);
  expect(settings.get(authKey)).toEqual({});
  expect(notes).toEqual(['demo dihapus.', 'crm dihapus.']);
  expect(page.textContent).not.toContain('crm');
  expect(page.textContent).toContain('docs');
}));
