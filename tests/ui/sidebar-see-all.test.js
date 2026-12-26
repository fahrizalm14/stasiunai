import { expect, test } from 'bun:test';
import { createSidebar } from '../../src/ui/sidebar.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { withDOM } from './dom-fixture.js';

function seed(store, count) {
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
  const sidebar = createSidebar(root, {
    onOpenMenu() {},
    onSelectConversation() {},
  });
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
  const sidebar = createSidebar(root, {
    onOpenMenu: () => {},
    onSelectConversation: () => {},
  });
  sidebar.render(store.state);

  const toggle = root.querySelector('.sidebar-more-btn');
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
  const sidebar = createSidebar(root, {
    onOpenMenu: () => {},
    onSelectConversation: () => {},
  });
  sidebar.render(store.state);

  expect(root.querySelector('.sidebar-more-btn').hidden).toBe(true);
  expect(root.querySelectorAll('.conv-item').length).toBe(10);
}));

test('project chat lists also limit rows and toggle the full list', () => withDOM(root => {
  const store = createStore();
  seed(store, 12);
  for (const conv of store.state.conversations) conv.projectId = 'pa';
  store.state.projects = [{ id: 'pa', name: 'A' }];
  const sidebar = createSidebar(root, {
    onOpenMenu: () => {},
    onSelectConversation: () => {},
  });
  sidebar.render(store.state);

  const group = root.querySelector('.project-group-item');
  const toggle = group.querySelector('.project-more-btn');
  const items = () => group.querySelectorAll('.conv-item').length;
  // Projects start collapsed; expand to inspect the limited chat list.
  expect(toggle.hidden).toBe(true);
  group.querySelector('.project-item').dispatchEvent(new Event('click'));
  expect(toggle.hidden).toBe(false);
  expect(toggle.textContent).toBe('Lihat semua (12)');
  expect(items()).toBe(10);

  toggle.dispatchEvent(new Event('click'));
  expect(items()).toBe(12);
  expect(toggle.textContent).toBe('Tampilkan lebih sedikit');

  toggle.dispatchEvent(new Event('click'));
  expect(items()).toBe(10);
}));
