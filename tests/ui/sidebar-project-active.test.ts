import { expect, test } from 'bun:test';
import { createSidebar, type SidebarHandlers } from '../../src/ui/sidebar.js';
import { createConversation, createStore, type Project } from '../../src/ui/state.js';
import { withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';

/** Maps conversation id to the status tone the sidebar should see for it. */
function setup(root: HTMLElement, tones: Map<string, string>) {
  const store = createStore();
  store.state.projects = [
    partial<Project>({ id: 'p1', name: 'Alpha', path: '/alpha' }),
    partial<Project>({ id: 'p2', name: 'Beta', path: '/beta' }),
  ];
  store.state.conversations = [
    createConversation({ id: 'c1', title: 'Rilis', projectId: 'p1', persisted: true, updatedAt: 2000 }),
    createConversation({ id: 'c2', title: 'Bug', projectId: 'p2', persisted: true, updatedAt: 1000 }),
  ];
  const sidebar = createSidebar(root, partial<SidebarHandlers>({
    onOpenMenu: () => {},
    onSelectConversation: () => {},
    getConversationStatus: conv => {
      const tone = tones.get(conv.id);
      return tone ? { label: tone, tone, queued: 0 } : null;
    },
  }));
  return { store, sidebar };
}

function projectGroup(root: HTMLElement, name: string): HTMLElement {
  const group = Array.from(root.querySelectorAll<HTMLElement>('.project-group-item'))
    .find(li => li.querySelector('.project-name')?.textContent === name);
  if (!group) throw new Error(`project ${name} is not rendered`);
  return group;
}

function activeMark(root: HTMLElement, name: string): HTMLElement {
  const mark = projectGroup(root, name).querySelector<HTMLElement>('.project-active-mark');
  if (!mark) throw new Error(`active mark missing for ${name}`);
  return mark;
}

test('project shows a running mark while its chat runs, even when the project is collapsed', () => withDOM(root => {
  const { store, sidebar } = setup(root, new Map([['c1', 'running']]));
  sidebar.render(store.state);

  // Projects start collapsed, so the mark is the only sign of the running chat.
  expect(projectGroup(root, 'Alpha').querySelector<HTMLElement>('.project-conv-list')?.hidden).toBe(true);
  expect(activeMark(root, 'Alpha').hidden).toBe(false);
  expect(activeMark(root, 'Beta').hidden).toBe(true);
  expect(projectGroup(root, 'Alpha').querySelector('.project-item')?.getAttribute('aria-label'))
    .toBe('Alpha, ada chat yang sedang berjalan');
}));

test('project mark clears once no chat in the project is running', () => withDOM(root => {
  const tones = new Map([['c1', 'running']]);
  const { store, sidebar } = setup(root, tones);
  sidebar.render(store.state);
  expect(activeMark(root, 'Alpha').hidden).toBe(false);

  tones.clear();
  sidebar.render(store.state);
  expect(activeMark(root, 'Alpha').hidden).toBe(true);
  expect(projectGroup(root, 'Alpha').querySelector('.project-item')?.getAttribute('aria-label')).toBeNull();
}));

test('non-running statuses such as done do not mark the project', () => withDOM(root => {
  const { store, sidebar } = setup(root, new Map([['c1', 'done'], ['c2', 'question']]));
  sidebar.render(store.state);

  expect(activeMark(root, 'Alpha').hidden).toBe(true);
  expect(activeMark(root, 'Beta').hidden).toBe(true);
}));

test('a running pinned chat still marks the project it belongs to', () => withDOM(root => {
  const { store, sidebar } = setup(root, new Map([['c2', 'running']]));
  store.state.conversations[1] = createConversation({
    id: 'c2', title: 'Bug', projectId: 'p2', pinned: true, persisted: true, updatedAt: 1000,
  });
  sidebar.render(store.state);

  expect(activeMark(root, 'Beta').hidden).toBe(false);
  expect(activeMark(root, 'Alpha').hidden).toBe(true);
}));
