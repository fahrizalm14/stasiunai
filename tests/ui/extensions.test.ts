import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Platform } from '../../src/platform/contract.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { openComposerAddMenu } from '../../src/ui/composer-add-menu.js';
import { createSidebar, type SidebarHandlers } from '../../src/ui/sidebar.js';
import { createStore, createConversation, type AppState, type Conversation, type Project } from '../../src/ui/state.js';
import { mountExtensions, type MountExtensionsOptions } from '../../src/ui/extensions.js';
import type { PopoverMenuItem } from '../../src/ui/popover.js';
import {
  childElements,
  requireAll,
  requireElement,
  requireItem,
  requireLast,
  requireMatch,
  waitFor,
  withDOM,
  type TestElement,
} from './dom-fixture.js';
import { partial } from './partial-fixtures.js';
import { appProjectFolder } from '../../src/core/cli-skills.js';
import { testPackage } from '../fixtures/mcp-apps/package.js';

type TextareaWithSelection = TestElement & {
  selectionStart: number;
  selectionEnd: number;
  setRangeText: (replacement: string, start: number, end: number) => void;
};

type ConfirmDialogElement = TestElement & {
  returnValue: string;
  close: (value?: string) => void;
  onclose: () => void;
};

interface SetupOptions {
  onPageChange?: MountExtensionsOptions['onPageChange'];
  rightPanel?: MountExtensionsOptions['rightPanel'];
  pickFolder?: MountExtensionsOptions['pickFolder'];
  pickPackage?: MountExtensionsOptions['pickPackage'];
  platform?: Platform;
  projects?: Project[];
  folder?: string;
  conv?: Conversation;
}

function invokeClick(el: TestElement): unknown {
  const handler = (el as unknown as { onclick?: (() => unknown) | null }).onclick;
  if (typeof handler !== 'function') throw new Error('Expected onclick handler on test element');
  return handler();
}

function invokeChange(el: TestElement): unknown {
  const handler = (el as unknown as { onchange?: (() => unknown) | null }).onchange;
  if (typeof handler !== 'function') throw new Error('Expected onchange handler on test element');
  return handler();
}

function requireSelect(item: PopoverMenuItem | undefined, label: string): () => unknown {
  if (!item?.onSelect) throw new Error(`Menu item missing onSelect: ${label}`);
  return item.onSelect;
}

function setup(main: TestElement, options: SetupOptions = {}) {
  const platform = options.platform ?? createFakePlatform({ home: '/home' });
  const settings = new Map<string, unknown>();
  const repo = {
    getSetting: async (key: string, fallback: unknown) => settings.get(key) ?? fallback,
    setSetting: async (key: string, value: unknown) => settings.set(key, value),
  };
  const conv = partial<Conversation>({ id: 'draft' });
  const appendNode = (parent: HTMLElement, cls: string): TestElement => {
    const node = document.createElement('div');
    node.className = cls;
    parent.append(node);
    return node as unknown as TestElement;
  };
  const sidebar = main.querySelector('.sidebar-actions') ?? appendNode(main, 'sidebar-actions');
  const composer = appendNode(main, 'composer-context');
  const draft = appendNode(main, 'composer-draft-controls');
  appendNode(draft, 'composer-textarea');
  const notes: string[] = [];
  let items: PopoverMenuItem[] = [];
  const popover = partial<NonNullable<MountExtensionsOptions['popover']>>({
    openMenu: opts => { items = opts.items; return true; },
  });
  const location = (name: string, scope: TestElement = requireElement(main, '.ext-page')) => {
    invokeClick(requireElement(scope, '.ext-location-trigger'));
    return items.find(i => i.label === name);
  };
  const add = (label: string) => {
    invokeClick(requireElement(requireElement(main, '.ext-page'), '.btn-primary'));
    return requireSelect(items.find(i => i.label === label), label)();
  };
  const sync = mountExtensions({
    onPageChange: options.onPageChange,
    popover,
    rightPanel: options.rightPanel,
    pickFolder: options.pickFolder ?? (() => {}),
    pickPackage: options.pickPackage,
    start: async () => undefined,
    sidebar: main,
    main,
    composer: main,
    closeDrawer() {},
    notify: msg => { notes.push(msg); },
    persist: async c => { c.id = 'saved'; c.persisted = true; },
    context: () => ({ repo, conv, folder: '/home', projects: [], ...options, platform }),
  });
  const rowMenu = (name: string) => {
    const btn = requireMatch(
      requireElement(main, '.ext-page'),
      '.panel-icon-btn',
      b => b.getAttribute('aria-label') === 'Opsi ' + name,
    );
    invokeClick(btn);
    return items;
  };
  return {
    add,
    location,
    rowMenu,
    sync,
    sidebar,
    composer,
    notes,
    platform,
    settings,
    page: requireElement(main, '.ext-page'),
    menu: requireElement(main, '.ext-menu'),
    editor: requireElement(main, '.ext-editor'),
  };
}

test.each(['Global', 'Studio', 'Pilih folder…'])('reviews and installs a local MCPB package in %s', async scope => {
  const home = realpathSync(mkdtempSync('/tmp/sai-plugin-'));
  try {
    const packageFile = home + '/fixture.mcpb';
    const project = home + '/studio';
    const folder = home + '/folder';
    mkdirSync(project);
    mkdirSync(folder);
    writeFileSync(packageFile, await testPackage());
    const platform = createNodePlatform();
    platform.fs.home = async () => home;
    await withDOM(async main => {
      const choices: Array<{ initial: string; select: () => Promise<void> }> = [];
      const { sidebar, page, editor, add, rowMenu, location } = setup(main, { platform, folder: project,
        projects: [partial<Project>({ name: 'Studio', path: project })],
        pickFolder: (_initial, select) => select(folder),
        pickPackage: (initial, select) => { choices.push({ initial, select: () => select(packageFile) }); } });
      await invokeClick(childElements(sidebar)[0]);
      await add('Pasang paket MCPB…');
      expect(location('Studio', editor)?.checked).toBe(true);
      expect(choices).toHaveLength(0);
      await requireSelect(location(scope, editor), scope)();
      const root = scope === 'Global' ? '' : scope === 'Studio' ? project : folder;
      const base = scope === 'Global' ? '.stasiunai' : appProjectFolder(root);
      await waitFor(() => requireElement(editor, '.ext-location-path').textContent, '~/' + base + '/mcp.json');
      await invokeClick(requireElement(editor, '.btn-primary'));
      expect(choices).toHaveLength(1);
      expect(choices[0].initial).toBe(root || project);
      await choices[0].select();
      expect(editor.textContent).toContain('Tinjau paket MCPB');
      expect(editor.textContent).toContain('Tabel uji');
      expect(editor.textContent).toContain(root || 'Global');
      expect(page.textContent).not.toContain('Paket MCPB · v1.0.0');
      const approve = requireItem(requireAll(editor, 'button'), item => item.textContent === 'Izinkan dan pasang', 'MCPB approval');
      await invokeClick(approve);
      expect(await platform.fs.exists(home + '/' + base + '/mcp.json')).toBe(true);
      if (root) expect(await platform.fs.exists(home + '/.stasiunai/mcp.json')).toBe(false);
      expect(page.textContent).toContain('Paket MCPB · v1.0.0');
      expect(rowMenu('tabel-uji').map(item => item.label)).toContain('Perbarui dari file…');
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 15_000);

test('sidebar editor locks bundled skill and saves an authored skill to the global directory', () => withDOM(async main => {
  const { add, sidebar, page, editor, platform, notes } = setup(main);
  await invokeClick(childElements(sidebar)[0]);
  expect(page.hidden).toBe(false);
  const find = (node: TestElement, text: string) => requireAll(node, 'button').find(b => b.textContent === text);
  await invokeClick(requireElement(page, '.ext-entry'));
  expect(requireElement(editor, 'textarea').readOnly).toBe(true);
  expect(find(editor, 'Hapus')).toBeUndefined();
  (editor as unknown as ConfirmDialogElement).close();
  await add('Buat skill');
  const name = requireElement(editor, 'input');
  name.value = 'demo';
  requireAll(editor, 'input')[1].value = 'contoh';
  const area = requireElement(editor, 'textarea');
  area.value = 'Baca data';
  await invokeClick(requireItem(requireAll(editor, 'button'), b => b.textContent === 'Simpan skill', 'Simpan skill'));
  expect(notes).toContain('Perubahan tersimpan di Global.');
  expect(await platform.fs.readText('/home/.stasiunai/skills/demo/SKILL.md')).toContain('Baca data');
  expect(page.textContent).toContain('demo');
}));

test('composer offers slash commands and skill mentions only at the start of the draft', () => withDOM(async main => {
  const { menu } = setup(main);
  const textarea = requireElement(main, '.composer-textarea') as unknown as TextareaWithSelection;
  textarea.setRangeText = (replacement, start, end) => {
    textarea.value = textarea.value.slice(0, start) + replacement + textarea.value.slice(end);
    textarea.selectionStart = textarea.selectionEnd = start + replacement.length;
  };
  function type(value: string) {
    textarea.value = value;
    textarea.selectionStart = textarea.selectionEnd = value.length;
    textarea.dispatchEvent(new Event('input'));
  }
  type('/');
  expect(menu.hidden).toBe(false);
  expect(menu.textContent).toContain('/btw');
  invokeClick(requireItem(childElements(menu), row => Boolean(row.textContent?.startsWith('/skill')), '/skill'));
  expect(textarea.value).toBe('/skill ');
  await waitFor(() => !menu.hidden, true);
  invokeClick(requireItem(childElements(menu), row => Boolean(row.textContent?.startsWith('stasiunai-create-skills')), 'stasiunai-create-skills'));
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
  const toggle = requireElement(requireElement(menu, '.ext-card'), 'input');
  toggle.checked = false;
  await invokeChange(toggle);
  expect([...settings.keys()][0]).toStartWith('ext.chat.saved.');
  await sync.open('Skills');
  expect(requireElement(requireElement(menu, '.ext-card'), 'input').checked).toBe(false);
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
  expect(requireElement(editor, 'pre').textContent).toContain('-Lama');
  expect(await platform.fs.readText(dir + '/SKILL.md')).toBe(before);
  await invokeClick(requireMatch(editor, 'button', b => b.textContent === 'Perbarui skill'));
  expect(await platform.fs.readText(dir + '/SKILL.md')).toBe(text);
}));

test('MCP sidebar uses shared inputs and saves authentication separately from the HTTP endpoint', () => withDOM(async main => {
  const { add, sidebar, page, editor, platform, settings, rowMenu } = setup(main);
  await invokeClick(childElements(sidebar)[0]);
  await add('Konektor MCP');
  const [name, url, bearer] = requireAll(editor, '.ui-input');
  name.value = 'test';
  url.value = 'https://example.org/mcp';
  bearer.value = 'local-only';
  await invokeClick(requireMatch(editor, 'button', b => b.textContent === 'Simpan MCP'));
  expect(JSON.parse(await platform.fs.readText('/home/.stasiunai/mcp.json'))).toEqual({
    mcpServers: { test: { type: 'http', url: url.value } },
  });
  expect([...settings.values()].some(
    v => typeof v === 'object' && v !== null && 'bearer' in v && v.bearer === 'local-only',
  )).toBe(true);
  expect(requireElement(page, '.ext-card').textContent).toContain('Belum diizinkan');
  await requireSelect(rowMenu('test').find(item => item.label === 'Edit'), 'Edit')();
  const [savedName, savedUrl, savedBearer] = requireAll(editor, '.ui-input');
  expect(savedName.value).toBe('test');
  expect(savedName.disabled).toBe(true);
  expect(savedUrl.value).toBe(url.value);
  expect(savedBearer.value).toBe('local-only');
  const [addHeader, addQuery] = requireAll(editor, '.ext-pair-add');
  await invokeClick(addHeader);
  await invokeClick(addQuery);
  expect(requireAll(editor, '.ui-input')).toHaveLength(7);
}));

test('select another project from a global chat and save skill without changing chat folder', () => withDOM(async main => {
  const { add, location, sidebar, editor, platform } = setup(main, {
    projects: [partial<Project>({ name: 'Studio', path: '/studio' })],
  });
  await platform.fs.mkdirp('/studio');
  await invokeClick(childElements(sidebar)[0]);
  await add('Buat skill');
  expect(editor.querySelector('select')).toBeNull();
  await requireSelect(location('Studio', editor), 'Studio')();
  await waitFor(() => location('Studio', editor)?.checked, true);
  const studio = appProjectFolder('/studio');
  expect(requireElement(editor, '.ext-location-path').textContent).toBe('~/' + studio + '/skills/');
  const [name, description] = requireAll(editor, 'input');
  name.value = 'demo';
  description.value = 'Saat meninjau kode';
  requireElement(editor, 'textarea').value = 'Baca kode';
  await invokeClick(requireElement(editor, '.btn-primary'));
  expect(await platform.fs.exists('/home/' + studio + '/skills/demo/SKILL.md')).toBe(true);
  expect(await platform.fs.exists('/studio/.stasiunai')).toBe(false);
  expect(await platform.fs.exists('/home/.stasiunai/skills/demo/SKILL.md')).toBe(false);
  expect(location('Studio')?.checked).toBe(true);
}));

test('folder picker targets MCP in a standalone folder without registering a project', () => withDOM(async main => {
  const { add, location, sidebar, editor, platform } = setup(main, { pickFolder: (_, select) => select('/folder') });
  await platform.fs.mkdirp('/folder');
  await invokeClick(childElements(sidebar)[0]);
  requireSelect(location('Pilih folder…'), 'Pilih folder…')();
  await waitFor(() => location('folder')?.checked, true);
  await add('Konektor MCP');
  expect(location('folder', editor)?.checked).toBe(true);
  const [name, url] = requireAll(editor, 'input');
  name.value = 'demo';
  url.value = 'https://example.org/mcp';
  await invokeClick(requireElement(editor, '.btn-primary'));
  expect(await platform.fs.exists('/home/' + appProjectFolder('/folder') + '/mcp.json')).toBe(true);
  expect(await platform.fs.exists('/folder/.stasiunai')).toBe(false);
  expect(await platform.fs.exists('/home/.stasiunai/mcp.json')).toBe(false);
}));

test('plus menu exposes both chat choices without dedicated composer buttons', () => {
  const opened: string[] = [];
  const popover = { openMenu({ items }: { items: PopoverMenuItem[] }) {
    for (const name of ['Skills', 'MCP']) requireSelect(items.find(i => i.label === name), name)();
  } };
  openComposerAddMenu(
    popover,
    partial<HTMLElement>({}),
    partial<HTMLInputElement>({}),
    partial<AppState>({}),
    partial<Conversation>({}),
    { onExtensions: kind => { opened.push(kind); } },
  );
  expect(opened).toEqual(['Skills', 'MCP']);
});

test('active project is preselected, switching to Global loads built-ins', () => withDOM(async main => {
  const { location, sidebar, page, platform } = setup(main, {
    folder: '/work',
    projects: [partial<Project>({ name: 'Studio', path: '/work' })],
  });
  await platform.fs.mkdirp('/work');
  await invokeClick(childElements(sidebar)[0]);
  expect(page.querySelector('select')).toBeNull();
  expect(requireElement(page, '.ext-location-trigger').textContent).toBe('Studio');
  expect(location('Studio')?.checked).toBe(true);
  await requireSelect(location('Global'), 'Global')();
  expect(location('Global')?.checked).toBe(true);
  expect(location('Studio')?.checked).toBe(false);
  expect(page.textContent).toContain('stasiunai-create-skills');
}));

test('single Plugin entry temporarily hides the open workspace panel', () => withDOM(async main => {
  const calls: [boolean, (boolean | undefined)?][] = [];
  const rightPanel = { isOpen: () => true, setOpen: (...args: [boolean, boolean?]) => { calls.push(args); } };
  const { sidebar, sync, page } = setup(main, { rightPanel });
  expect(sidebar.children.length).toBe(1);
  expect(sidebar.textContent).toBe('Plugin');
  await invokeClick(childElements(sidebar)[0]);
  await invokeClick(childElements(sidebar)[0]);
  expect(page.hidden).toBe(false);
  sync.close();
  expect(calls).toEqual([[false, false], [true, false]]);
}));

test('returning to the same chat exits Plugin and cancels pending navigation', () => withDOM(async main => {
  const changes: boolean[] = [];
  const conv = partial<Conversation>({ id: 'current' });
  const { sidebar, sync, page } = setup(main, { conv, onPageChange: open => { changes.push(open); } });
  const plugin = childElements(sidebar)[0];
  await invokeClick(plugin);
  expect(plugin.getAttribute('aria-current')).toBe('page');
  sync(conv);
  expect(page.hidden).toBe(false);
  sync.close();
  sync(conv);
  expect(page.hidden).toBe(true);
  expect(plugin.getAttribute('aria-current')).toBeNull();
  const loading = invokeClick(plugin);
  sync.close();
  await loading;
  expect(page.hidden).toBe(true);
  expect(changes).toEqual([true, false, true, false]);
  await invokeClick(plugin);
  sync(partial<Conversation>({ id: 'other' }));
  expect(page.hidden).toBe(true);
  expect(changes).toEqual([true, false, true, false, true, false]);
}));

test('Plugin is the only current sidebar page from click through catalog load and refresh', () => withDOM(async main => {
  const { state } = createStore();
  const conv = createConversation({ id: 'chat', title: 'Chat', persisted: true, projectId: 'p' });
  state.projects = [partial<Project>({ id: 'p', name: 'Project' })];
  state.conversations = [conv];
  state.activeConversationId = conv.id;
  const sidebar = createSidebar(main, partial<SidebarHandlers>({
    onSelectConversation(id: string) {
      expect(id).toBe(conv.id);
      sync.close();
    },
  }));
  sidebar.render(state);
  const { sync, page } = setup(main, { conv, onPageChange: sidebar.setPluginOpen });
  const plugin = requireLast(childElements(requireElement(main, '.sidebar-actions')), 'plugin button');
  const chat = requireElement(main, '.conv-item');
  expect(chat.getAttribute('aria-current')).toBe('page');
  const loading = invokeClick(plugin);
  function checkSelection() {
    expect(plugin.getAttribute('aria-current')).toBe('page');
    expect(chat.getAttribute('aria-current')).toBeNull();
    expect(requireAll(main, '.is-active')).toHaveLength(0);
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
  expect(requireElement(box, '.ext-tool-name').textContent).toBe('list_leads');
  expect(requireElement(box, '.ext-tool-desc').textContent).toBe('<b>Daftar</b> lead');
  renderTools(box, { state: 'error' });
  expect(box.querySelector('.ext-tools-list')).toBeNull();
  expect(box.textContent).toContain('Koneksi gagal');
}));

test('composer popover uses styled switches and keeps the chat search', () => withDOM(async main => {
  const { sync, menu } = setup(main);
  await sync.open('Skills');
  expect(requireElement(menu, '.ext-menu-title').textContent).toBe('Skills');
  expect(requireElement(requireElement(menu, '.ext-card'), 'input').className).toContain('ext-switch');
  expect(requireElement(menu, '.ext-menu-manage').textContent).toBe('Kelola plugin');
}));

test('Semua lokasi lists Global and every project in their own sections', () => withDOM(async main => {
  const projects = [
    partial<Project>({ name: 'Studio', path: '/studio' }),
    partial<Project>({ name: 'Toko', path: '/toko' }),
  ];
  const { location, sidebar, platform } = setup(main, { projects });
  for (const root of ['/studio', '/toko']) await platform.fs.mkdirp(root);
  const write = async (dir: string, name: string) => {
    await platform.fs.mkdirp(dir + '/' + name);
    await platform.fs.writeText(dir + '/' + name + '/SKILL.md', '---\nname: ' + name + '\ndescription: d\n---\nIsi');
  };
  await write('/home/.stasiunai/skills', 'umum');
  await write('/home/' + appProjectFolder('/studio') + '/skills', 'studio-skill');
  await write('/home/' + appProjectFolder('/toko') + '/skills', 'toko-skill');
  await invokeClick(childElements(sidebar)[0]);
  await requireSelect(location('Semua lokasi'), 'Semua lokasi')();
  const page = requireElement(main, '.ext-page');
  await waitFor(() => requireAll(page, '.ext-section').length, 4);
  const sections = requireAll(page, '.ext-section').map(s => s.textContent);
  expect(sections[0]).toContain('Global');
  expect(sections[0]).toContain('umum');
  expect(sections[1]).toContain('Studio');
  expect(sections[1]).toContain('studio-skill');
  expect(sections[1]).not.toContain('toko-skill');
  expect(sections[2]).toContain('toko-skill');
  expect(requireElement(page, '.ext-location-trigger').textContent).toBe('Semua lokasi');
  const editor = requireElement(main, '.ext-editor');
  const entry = requireMatch(page, '.ext-entry', e => Boolean(e.textContent?.includes('toko-skill')));
  await invokeClick(entry);
  await waitFor(() => editor.open, true);
  expect(requireElement(editor, '.ext-location-path').textContent).toBe('~/' + appProjectFolder('/toko') + '/skills/');
  const area = requireElement(editor, 'textarea');
  area.value = area.value.replace('Isi', 'Baru');
  await invokeClick(requireMatch(editor, 'button', b => b.textContent === 'Perbarui skill'));
  expect(await platform.fs.readText('/home/' + appProjectFolder('/toko') + '/skills/toko-skill/SKILL.md')).toContain('Baru');
  await waitFor(() => requireElement(page, '.ext-location-trigger').textContent, 'Semua lokasi');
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
  await invokeClick(childElements(sidebar)[0]);
  for (const name of ['stasiunai-create-skills', 'stasiunai-guide']) {
    expect(rowMenu(name).some(i => i.label === 'Hapus')).toBe(false);
  }
  const remove = async (name: string, answer: string) => {
    const done = requireSelect(rowMenu(name).find(i => i.label === 'Hapus'), 'Hapus')();
    const dialog = requireElement(main, '.panel-confirm-dialog') as unknown as ConfirmDialogElement;
    expect(dialog.textContent).toContain('Hapus ' + name + ' dari Global?');
    // The DOM fixture has no returnValue or onclose support on dialogs.
    dialog.close = value => { dialog.returnValue = value ?? ''; dialog.onclose(); };
    invokeClick(requireMatch(dialog, 'button', b => b.textContent === answer));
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

test('turning off, changing or removing a connector ends its running sessions', () => withDOM(async main => {
  const { rowMenu, sidebar, sync, menu, editor, platform, settings } = setup(main, { conv: partial<Conversation>({ id: 'chat-1', persisted: true }) });
  const base = '/home/.stasiunai', url = 'https://example.org/mcp';
  const ended: unknown[][] = [];
  Object.assign(platform, { mcp: { revoke: async (...args: unknown[]) => { ended.push(args); } } });
  await platform.fs.mkdirp(base);
  await platform.fs.writeText(base + '/mcp.json', JSON.stringify({ mcpServers: { crm: { type: 'http', url } } }));
  const key = JSON.stringify([base, 'MCP', 'crm', url]);
  settings.set('ext.trust.' + key, true).set('ext.default.' + key, true);

  await sync.open('MCP');
  const chatSwitch = requireElement(requireElement(menu, '.ext-card'), 'input');
  chatSwitch.checked = false;
  await invokeChange(chatSwitch);
  expect(ended).toEqual([['crm', null, 'chat-1', 'ext.auth.' + key]]);

  await invokeClick(childElements(sidebar)[0]);
  await requireSelect(rowMenu('crm').find(i => i.label === 'Nonaktifkan'), 'Nonaktifkan')();
  expect(ended[1]).toEqual(['crm', null, null, 'ext.auth.' + key]);

  await requireSelect(rowMenu('crm').find(i => i.label === 'Edit'), 'Edit')();
  await invokeClick(requireMatch(editor, 'button', b => b.textContent === 'Simpan MCP'));
  expect(ended).toHaveLength(3);

  const done = requireSelect(rowMenu('crm').find(i => i.label === 'Hapus'), 'Hapus')();
  const dialog = requireElement(main, '.panel-confirm-dialog') as unknown as ConfirmDialogElement;
  dialog.close = value => { dialog.returnValue = value ?? ''; dialog.onclose(); };
  invokeClick(requireMatch(dialog, 'button', b => b.textContent === 'Hapus'));
  await done;
  expect(ended).toHaveLength(4);
}));
