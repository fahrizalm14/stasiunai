import { test, expect } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import { mountExtensions } from '../../src/ui/extensions.js';
import { withDOM, waitFor } from './dom-fixture.js';

function setup(main) {
  const platform = createFakePlatform({ home: '/home' });
  const settings = new Map();
  const repo = { getSetting: async (key, fallback) => settings.get(key) ?? fallback,
    setSetting: async (key, value) => settings.set(key, value) };
  const conv = { id: 'draft' };
  const add = (parent, cls) => {
    const node = document.createElement('div');
    node.className = cls;
    parent.append(node);
    return node;
  };
  const sidebar = add(main, 'sidebar-actions');
  const composer = add(main, 'composer-context');
  const draft = add(main, 'composer-draft-controls');
  add(draft, 'composer-textarea');
  const notes = [];
  mountExtensions({ sidebar: main, main, composer: main, closeDrawer() {}, notify: msg => notes.push(msg),
    persist: async c => { c.id = 'saved'; c.persisted = true; },
    context: () => ({ repo, conv, platform, folder: '/home' }) });
  return { sidebar, composer, notes, platform, settings, page: main.querySelector('.ext-page'),
    menu: main.querySelector('.ext-menu'), editor: main.querySelector('.ext-editor') };
}

test('sidebar editor locks bundled skill and saves an authored skill to the global directory', () => withDOM(async main => {
  const { sidebar, page, editor, platform, notes } = setup(main);
  await sidebar.children[0].onclick();
  expect(page.hidden).toBe(false);
  const find = (node, text) => node.querySelectorAll('button').find(b => b.textContent === text);
  await find(page, 'Lihat').onclick();
  expect(editor.querySelector('textarea').readOnly).toBe(true);
  expect(find(editor, 'Hapus')).toBeUndefined();
  editor.close();
  find(page, '+ Tulis skill').onclick();
  const name = editor.querySelector('input');
  name.value = 'demo';
  name.oninput();
  const area = editor.querySelector('textarea');
  area.value = area.value.replace('description: ', 'description: contoh') + 'Baca data';
  await find(editor, 'Simpan skill').onclick();
  expect(notes).toContain('Perubahan tersimpan.');
  expect(await platform.fs.readText('/home/.stasiunai/skills/demo/SKILL.md')).toContain('Baca data');
  expect(page.textContent).toContain('demo');
}));

test('composer switch follows stored chat ID and leaves global default intact', () => withDOM(async main => {
  const { composer, menu, settings } = setup(main);
  await composer.children[0].onclick();
  const toggle = menu.querySelector('.ext-card').querySelector('input');
  toggle.checked = false;
  await toggle.onchange();
  expect([...settings.keys()][0]).toStartWith('ext.chat.saved.');
  await composer.children[0].onclick();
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
  const { sidebar, page, editor, platform, settings } = setup(main);
  await sidebar.children[1].onclick();
  page.querySelectorAll('button').find(b => b.textContent === '+ Tambah MCP').onclick();
  const [name, url, bearer] = editor.querySelectorAll('input');
  name.value = 'test';
  url.value = 'https://example.org/mcp';
  bearer.value = 'local-only';
  await editor.querySelectorAll('button').find(b => b.textContent === 'Simpan MCP').onclick();
  expect(JSON.parse(await platform.fs.readText('/home/.stasiunai/mcp.json'))).toEqual({
    mcpServers: { test: { type: 'http', url: url.value } },
  });
  expect([...settings.values()].some(v => v?.bearer === 'local-only')).toBe(true);
  expect(page.querySelector('.ext-card').querySelector('input').checked).toBe(false);
}));
