import { expect, test } from 'bun:test';
import { createSidebar, type SidebarHandlers } from '../../src/ui/sidebar.js';
import { createConversation, createStore, type Project, type Store } from '../../src/ui/state.js';
import { requireElement, withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';

function seed(store: Store, count: number) {
  store.state.conversations = [];
  for (let i = 0; i < count; i += 1) {
    store.state.conversations.push(createConversation({
      id: `c${i}`,
      title: `Chat ${i}`,
      persisted: true,
      loaded: false,
      updatedAt: 1_000 + i,
    }));
  }
}

test('sidebar shows skeletons until storage finishes opening', () => withDOM(root => {
  const store = createStore();
  const sidebar = createSidebar(root, partial<SidebarHandlers>({
    onOpenMenu() {},
    onSelectConversation() {},
  }));
  store.state.storageOpening = true;
  sidebar.render(store.state);
  expect(root.querySelectorAll('.sidebar-list-loading')).toHaveLength(2);
  store.state.storageOpening = false;
  seed(store, 1);
  sidebar.render(store.state);
  expect(root.querySelectorAll('.sidebar-list-loading')).toHaveLength(0);
  expect(root.textContent).toContain('Chat 0');
}));

test('sidebar shows a limited list of conversations and toggles the full list', () => withDOM(root => {
  const store = createStore();
  seed(store, 12);
  const sidebar = createSidebar(root, partial<SidebarHandlers>({
    onOpenMenu: () => {},
    onSelectConversation: () => {},
  }));
  sidebar.render(store.state);

  const toggle = requireElement(root, '.sidebar-more-btn');
  const items = () => root.querySelectorAll('.conv-item').length;
  expect(toggle.hidden).toBe(false);
  expect(toggle.textContent).toBe('Lihat semua (12)');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(items()).toBe(10);

  toggle.dispatchEvent(new Event('click'));
  expect(items()).toBe(12);
  expect(toggle.textContent).toBe('Tampilkan lebih sedikit');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');

  toggle.dispatchEvent(new Event('click'));
  expect(items()).toBe(10);
}));

test('sidebar hides the see-all toggle when the list fits the limit', () => withDOM(root => {
  const store = createStore();
  seed(store, 10);
  const sidebar = createSidebar(root, partial<SidebarHandlers>({
    onOpenMenu: () => {},
    onSelectConversation: () => {},
  }));
  sidebar.render(store.state);

  expect(requireElement(root, '.sidebar-more-btn').hidden).toBe(true);
  expect(root.querySelectorAll('.conv-item').length).toBe(10);
}));

test('project chat lists also limit rows and toggle the full list', () => withDOM(root => {
  const store = createStore();
  seed(store, 12);
  for (const conv of store.state.conversations) conv.projectId = 'pa';
  store.state.projects = [partial<Project>({ id: 'pa', name: 'A' })];
  const sidebar = createSidebar(root, partial<SidebarHandlers>({
    onOpenMenu: () => {},
    onSelectConversation: () => {},
  }));
  sidebar.render(store.state);

  const group = requireElement(root, '.project-group-item');
  const toggle = requireElement(group, '.project-more-btn');
  const items = () => group.querySelectorAll('.conv-item').length;
  // Projects start collapsed; expand to inspect the limited chat list.
  expect(toggle.hidden).toBe(true);
  requireElement(group, '.project-item').dispatchEvent(new Event('click'));
  expect(toggle.hidden).toBe(false);
  expect(toggle.textContent).toBe('Lihat semua (12)');
  expect(items()).toBe(10);

  toggle.dispatchEvent(new Event('click'));
  expect(items()).toBe(12);
  expect(toggle.textContent).toBe('Tampilkan lebih sedikit');

  toggle.dispatchEvent(new Event('click'));
  expect(items()).toBe(10);
}));
