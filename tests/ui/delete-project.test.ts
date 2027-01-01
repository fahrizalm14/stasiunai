import { expect, test } from 'bun:test';
import { createDeleteProjectDialog } from '../../src/ui/delete-project-dialog.js';
import { createSidebar, type SidebarHandlers } from '../../src/ui/sidebar.js';
import { createStore, type Project } from '../../src/ui/state.js';
import { requireElement, requireItem, requireLast, waitFor, withDOM } from './dom-fixture.js';
import { partial } from './partial-fixtures.js';

test('the project menu offers delete last and passes the project id and name', () => withDOM(async root => {
  const store = createStore();
  store.state.projects = [partial<Project>({ id: 'p1', name: 'Web Utama', path: '/work/web' })];
  const menus: Parameters<SidebarHandlers['onOpenMenu']>[0][] = [];
  const deletes: [string, string][] = [];
  const sidebar = createSidebar(root, {
    onNewChat() {}, onSelectConversation() {}, onRenameConversation() {}, onTogglePin() {},
    onArchiveConversation() {}, onNewProject() {}, onEditProject() {}, onArchiveProject() {}, onOpenSettings() {},
    onDeleteProject: (id, name) => { deletes.push([id, name]); },
    onOpenMenu: opts => { menus.push(opts); },
  });
  sidebar.render(store.state);
  requireElement(root, '.project-menu-btn').dispatchEvent(new Event('click'));
  const menu = requireItem(menus, () => true, 'project menu');
  expect(menu.items.map(item => item.label)).toEqual(['Edit proyek', 'Arsipkan proyek', 'Hapus proyek…']);
  requireLast(menu.items, 'delete item').onSelect?.();
  expect(deletes).toEqual([['p1', 'Web Utama']]);
}));

test('project deletion needs confirmation and keeps the dialog open on failure', () => withDOM(async root => {
  const calls: string[] = [];
  let blocked = true;
  const dialog = createDeleteProjectDialog(root, {
    async onConfirm(id) {
      calls.push(id);
      if (blocked) throw new Error('Tunggu tugas chat proyek selesai sebelum menghapus proyek.');
    },
  });
  const el = requireElement(root, 'dialog');
  const confirm = requireElement(el, '.btn-primary');

  dialog.open('p1', 'Web Utama');
  expect(requireElement(el, '.dialog-body').textContent).toContain('Web Utama');
  requireElement(el, '.btn-secondary').dispatchEvent(new Event('click'));
  expect(el.open).toBe(false);
  expect(calls).toEqual([]);

  dialog.open('p1', 'Web Utama');
  confirm.dispatchEvent(new Event('click'));
  await waitFor(() => requireElement(el, '.is-error').hidden, false);
  expect(el.open).toBe(true);
  expect(requireElement(el, '.is-error').textContent).toContain('Tunggu tugas chat');

  blocked = false;
  confirm.dispatchEvent(new Event('click'));
  await waitFor(() => el.open, false);
  expect(calls).toEqual(['p1', 'p1']);
}));
