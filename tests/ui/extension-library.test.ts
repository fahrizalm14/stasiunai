import { test, expect } from 'bun:test';
import { withDOM } from './dom-fixture.js';
import { libraryPage, librarySkeleton } from '../../src/ui/extension-library.js';

test('one plugin library filters MCP, global and project skills and searches descriptions', () => withDOM(page => {
  const group = { scope: 'Proyek', root: '/demo', mcp: {} };
  const data = {
    scopes: [{ scope: 'Global' }, group], errors: [],
    items: [
      { name: 'review', description: 'Tinjau kode', scope: 'Global', kind: 'Skills' },
      { name: 'stasiunai-create-skills', description: 'Buat skill', scope: 'Bawaan', kind: 'Skills' },
      { name: 'internal', target: 'https://example.org', scope: 'Proyek', kind: 'MCP' },
    ],
  };
  let items;
  libraryPage(page, data, group, { openMenu: options => { items = options.items; }, switchScope: async () => true });
  expect(page.querySelector('.gate-title').textContent).toBe('Plugin');
  const tabs = page.querySelectorAll('.theme-segment-btn');
  expect(tabs.map(t => t.textContent)).toEqual(['Semua', 'Konektor', 'Skills']);
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(3);
  tabs[1].onclick();
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(1);
  expect(page.querySelector('strong').textContent).toBe('internal');
  tabs[2].onclick();
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(2);
  const search = page.querySelector('input');
  search.value = 'TINJAU';
  search.oninput();
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(1);
  page.querySelector('.btn-primary').onclick();
  expect(items.map(i => i.label)).toEqual(['Konektor MCP', 'Buat skill', 'Buat skill dengan AI']);
  page.querySelector('.ext-location-trigger').onclick();
  expect(items.filter(i => i.label).map(i => [i.label, Boolean(i.checked)])).toEqual([['Semua lokasi', false], ['Global', false], ['Proyek', true]]);
}));

test('long sections preview five rows and expand with Tampilkan semua', () => withDOM(page => {
  const group = { scope: 'Global', root: '' };
  const items = Array.from({ length: 7 }, (_, n) => ({ name: 'skill-' + n, scope: 'Global', kind: 'Skills', enabled: n > 0 }));
  libraryPage(page, { scopes: [group], errors: [], items }, group, { openMenu() {} });
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(5);
  expect([...page.querySelectorAll('.ext-status')].slice(0, 2).map(b => [b.textContent, b.dataset.state]))
    .toEqual([['Nonaktif', 'off'], ['Aktif', 'on']]);
  page.querySelector('.ext-show-all').onclick();
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(7);
  expect(page.querySelector('.ext-show-all').textContent).toBe('Tampilkan lebih sedikit');
}));

test('loading skeleton mirrors the page and announces progress', () => withDOM(page => {
  page.replaceChildren(librarySkeleton());
  expect(page.querySelector('.ext-skeleton').getAttribute('aria-busy')).toBe('true');
  expect(page.querySelectorAll('.ext-bone-row')).toHaveLength(5);
  expect(page.querySelector('.sr-only').textContent).toBe('Memuat plugin…');
}));

test('MCP status shows whether the connection is allowed', () => withDOM(page => {
  const group = { scope: 'Global', root: '' };
  const items = [
    { name: 'crm', scope: 'Global', kind: 'MCP', target: 'https://example.com/mcp', trusted: false, enabled: false },
    { name: 'docs', scope: 'Global', kind: 'MCP', target: 'https://example.org/mcp', trusted: true, enabled: true },
  ];
  libraryPage(page, { scopes: [group], errors: [], items }, group, { openMenu() {} });
  expect([...page.querySelectorAll('.ext-status')].map(b => b.textContent)).toEqual(['Belum diizinkan', 'Aktif']);
}));
