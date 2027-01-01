import { expect, test } from 'bun:test';
import { migrations } from '../../src/core/store/migrate.js';
import { openStore } from '../../src/core/store/repo.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createPersistence } from '../../src/ui/persist.js';
import { createSidebar, type SidebarHandlers } from '../../src/ui/sidebar.js';
import { createStore, type Project } from '../../src/ui/state.js';
import { withStoreDir } from '../store/fixture.js';
import { requireElement, requireLast, waitFor, withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';
import { makePartialPlatform } from './editor-platform-fixture.js';

const platform = createNodePlatform();

test('the pin migration keeps projects, starts them unpinned, and turns remote mode off', () => withStoreDir(async dir => {
  await openStore(platform, { dir, migrations: migrations.filter(migration => migration.version < 24) });
  await createSqlite(platform, `${dir}/stasiunai.db`).write(`
    INSERT INTO projects (id, name, path, remote, default_agent, created_at, updated_at)
    VALUES ('old', 'Lama', '', 1, 'agy', 1, 1);`);
  const store = await openStore(platform, { dir });
  expect(await store.getProject('old')).toMatchObject({ name: 'Lama', defaultAgent: 'agy', remote: false, pinned: false });
}));

test('pinned projects move to the top and stay there after reopening', () => withStoreDir(async dir => {
  const repo = await openStore(platform, { dir });
  for (const name of ['Alpha', 'Beta', 'Zebra']) await repo.createProject({ id: name, name });
  const bridge = makePartialPlatform({ ...platform, kind: 'bridge' });
  const open = async () => {
    const store = createStore();
    const persistence = createPersistence({ store, openStoreImpl: async () => repo });
    await persistence.init(bridge);
    return { persistence, state: store.state, names: () => store.state.projects.map(project => project.name) };
  };
  const first = await open();
  expect(first.names()).toEqual(['Alpha', 'Beta', 'Zebra']);
  await first.persistence.togglePinProject('Zebra', true);
  expect(first.names()).toEqual(['Zebra', 'Alpha', 'Beta']);
  await first.persistence.updateProject('Zebra', { name: 'Zulu' });
  expect(first.names()).toEqual(['Zulu', 'Alpha', 'Beta']);

  const second = await open();
  expect(second.names()).toEqual(['Zulu', 'Alpha', 'Beta']);
  await second.persistence.togglePinProject('Zebra', false);
  expect(second.names()).toEqual(['Alpha', 'Beta', 'Zulu']);
  await second.persistence.togglePinProject('missing', true);
  expect(second.state.historyError).toContain('Gagal menyematkan proyek');
}));

test('the project menu toggles the pin and pinned rows show a mark', () => withDOM(async root => {
  const store = createStore();
  const project = partial<Project>({ id: 'p1', name: 'Web', path: '/work/web' });
  store.state.projects = [project];
  const menus: Parameters<SidebarHandlers['onOpenMenu']>[0][] = [];
  const calls: [string, boolean][] = [];
  const sidebar = createSidebar(root, {
    onNewChat() {}, onSelectConversation() {}, onRenameConversation() {}, onTogglePin() {},
    onArchiveConversation() {}, onNewProject() {}, onEditProject() {}, onArchiveProject() {}, onOpenSettings() {},
    onTogglePinProject: (id, pinned) => { calls.push([id, pinned]); },
    onOpenMenu: opts => { menus.push(opts); },
  });
  const choose = async (label: string) => {
    const button = requireElement(root, '.project-menu-btn');
    button.dispatchEvent(new Event('click'));
    const item = requireLast(menus, 'project menu').items.find(entry => entry.label === label);
    if (!item) throw new Error(`Expected menu item ${label}`);
    item.onSelect?.();
    await waitFor(() => button.disabled, false);
  };
  sidebar.render(store.state);
  expect(requireElement(root, '.project-pin-mark').hidden).toBe(true);
  await choose('Sematkan proyek');

  store.state.projects = [{ ...project, pinned: true }];
  sidebar.render(store.state);
  expect(requireElement(root, '.project-pin-mark').hidden).toBe(false);
  await choose('Lepas sematan');
  expect(calls).toEqual([['p1', true], ['p1', false]]);
}));
