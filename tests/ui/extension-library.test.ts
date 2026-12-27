import { test, expect } from 'bun:test';
import { requireAll, requireElement, withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';
import {
  libraryPage,
  librarySkeleton,
  type ExtensionCatalogData,
  type ExtensionLibraryHandlers,
  type ExtensionLibraryItem,
  type ExtensionScopeGroup,
} from '../../src/ui/extension-library.js';
import type { PopoverMenuItem } from '../../src/ui/popover.js';

const fire = (el: HTMLElement, handler: 'onclick' | 'oninput') => {
  (el[handler] as (() => void) | null)?.();
};

test('one plugin library filters MCP, global and project skills and searches descriptions', () => withDOM(page => {
  const group: ExtensionScopeGroup = { scope: 'Proyek', root: '/demo', mcp: true };
  const data: ExtensionCatalogData = {
    scopes: [{ scope: 'Global', root: '' }, group], errors: [],
    items: [
      { name: 'review', description: 'Tinjau kode', scope: 'Global', kind: 'Skills' },
      { name: 'stasiunai-create-skills', description: 'Buat skill', scope: 'Bawaan', kind: 'Skills' },
      { name: 'internal', target: 'https://example.org', scope: 'Proyek', kind: 'MCP' },
    ],
  };
  let items: PopoverMenuItem[] = [];
  let className: string | undefined;
  libraryPage(page, data, group, partial<ExtensionLibraryHandlers>({
    openMenu: options => { items = options.items; className = (options as { className?: string }).className; },
    switchScope: async () => true,
  }));
  expect(requireElement(page, '.gate-title').textContent).toBe('Plugin');
  const tabs = requireAll(page, '.theme-segment-btn');
  expect(tabs.map(t => t.textContent)).toEqual(['Semua', 'Konektor', 'Skills']);
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(3);
  fire(tabs[1]!, 'onclick');
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(1);
  expect(requireElement(page, 'strong').textContent).toBe('internal');
  fire(tabs[2]!, 'onclick');
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(2);
  const search = requireElement(page, 'input');
  search.value = 'TINJAU';
  fire(search, 'oninput');
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(1);
  fire(requireElement(page, '.btn-primary'), 'onclick');
  expect(items.map(i => i.label)).toEqual(['Konektor MCP', 'Buat skill', 'Buat skill dengan AI']);
  fire(requireElement(page, '.ext-location-trigger'), 'onclick');
  expect(items.filter(i => i.label).map(i => [i.label, Boolean(i.checked)])).toEqual([['Semua lokasi', false], ['Global', false], ['Proyek', true]]);
  // This class caps the menu height when there are many projects.
  expect(className).toBe('popover-location-menu');
}));

test('long sections preview five rows and expand with Tampilkan semua', () => withDOM(page => {
  const group: ExtensionScopeGroup = { scope: 'Global', root: '' };
  const items: ExtensionLibraryItem[] = Array.from({ length: 7 }, (_, n) => ({ name: 'skill-' + n, scope: 'Global', kind: 'Skills', enabled: n > 0 }));
  libraryPage(page, { scopes: [group], errors: [], items }, group, partial<ExtensionLibraryHandlers>({ openMenu() {} }));
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(5);
  expect(requireAll(page, '.ext-status').slice(0, 2).map(b => [b.textContent, b.dataset.state]))
    .toEqual([['Nonaktif', 'off'], ['Aktif', 'on']]);
  fire(requireElement(page, '.ext-show-all'), 'onclick');
  expect(page.querySelectorAll('.ext-entry')).toHaveLength(7);
  expect(requireElement(page, '.ext-show-all').textContent).toBe('Tampilkan lebih sedikit');
}));

test('loading skeleton mirrors the page and announces progress', () => withDOM(page => {
  page.replaceChildren(librarySkeleton());
  expect(requireElement(page, '.ext-skeleton').getAttribute('aria-busy')).toBe('true');
  expect(page.querySelectorAll('.ext-bone-row')).toHaveLength(5);
  expect(requireElement(page, '.sr-only').textContent).toBe('Memuat plugin…');
}));

test('MCP status shows whether the connection is allowed', () => withDOM(page => {
  const group: ExtensionScopeGroup = { scope: 'Global', root: '' };
  const items: ExtensionLibraryItem[] = [
    { name: 'crm', scope: 'Global', kind: 'MCP', target: 'https://example.com/mcp', trusted: false, enabled: false },
    { name: 'docs', scope: 'Global', kind: 'MCP', target: 'https://example.org/mcp', trusted: true, enabled: true },
  ];
  libraryPage(page, { scopes: [group], errors: [], items }, group, partial<ExtensionLibraryHandlers>({ openMenu() {} }));
  expect(requireAll(page, '.ext-status').map(b => b.textContent)).toEqual(['Belum diizinkan', 'Aktif']);
}));
