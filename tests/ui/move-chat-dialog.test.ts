import { expect, test } from 'bun:test';
import { createMoveChatDialog } from '../../src/ui/move-chat-dialog.js';
import { applyMove, moveBlockReason, planMove, type MoveChatOptions } from '../../src/ui/move-chat.js';
import { createConversation, type Project } from '../../src/ui/state.js';
import { requireAll, waitFor, withDOM } from './dom-fixture.js';
import { chatMessage, partial } from './partial-fixtures.js';

const folder = (id: string, path: string, primary = false) => ({ id, name: id, path, primary, projectId: 'pb' });
const projects = [
  partial<Project>({ id: 'pa', name: 'Alpha', path: '/p/a', permission: 'edit' }),
  partial<Project>({ id: 'pb', name: 'Beta', path: '/p/b', permission: 'ask',
    folders: [folder('f1', '/p/b', true), folder('f2', '/p/c')] as Project['folders'] }),
];
const state = { projects, globalDefaults: { permission: 'read-only' } } as Parameters<typeof planMove>[0];

function chat() {
  const conv = createConversation();
  Object.assign(conv, { projectId: 'pa', persisted: true, cwd: '/p/a', activePermission: 'edit', title: 'Fitur cuti' });
  return conv;
}

test('a plan uses only the target context and never the source folder or grants', () => {
  const conv = chat();
  conv.sessions = { claude: 's1' };
  conv.messages = [chatMessage({ role: 'user', text: 'Halo' })];
  const plan = planMove(state, '/home/u', conv, 'pb', { folderIds: ['f2'] });
  expect(plan).toMatchObject({ projectId: 'pb', cwd: '/p/c', additionalDirs: [], permission: 'ask', folderIds: ['f2'] });
  applyMove(conv, plan);
  expect(conv).toMatchObject({ projectId: 'pb', cwd: '/p/c', activePermission: 'ask', sessions: {} });
  expect(conv.messages).toHaveLength(1);

  const free = planMove(state, '/home/u', conv, null);
  expect(free).toMatchObject({ projectId: null, permission: 'read-only', ownFolder: true });
  expect(free.cwd).toContain(conv.id);
  expect(planMove(state, '/home/u', conv, null, { folderPath: '/p/pilihan' })).toMatchObject({ cwd: '/p/pilihan', ownFolder: false });
  expect(() => planMove(state, '/home/u', conv, 'hilang')).toThrow('Proyek tujuan tidak ditemukan');
  conv.permissionOverride = true;
  expect(planMove(state, '/home/u', conv, null).permission).toBe('ask');
});

test('worktree and active work explain why the chat stays', () => {
  const conv = chat();
  expect(moveBlockReason(conv, false)).toBe('');
  expect(moveBlockReason(conv, true)).toContain('Tunggu tugas chat ini selesai');
  conv.worktree = { path: '/wt', base: 'main', repo: '/p/a' };
  expect(moveBlockReason(conv, false)).toContain('/p/a');
});

test('the dialog marks the current place, previews the target and keeps a failed move open', () => withDOM(async root => {
  const conv = chat();
  const moves: Array<[string | null, MoveChatOptions]> = [];
  let fail = true;
  const dialog = createMoveChatDialog(root, {
    getConversation: () => conv, getProjects: () => projects,
    preview: async (_id, target, options) => ({ plan: planMove(state, '/home/u', conv, target, options), blocked: '' }),
    move: async (_id, target, options) => {
      if (fail) throw new Error('Database terkunci.');
      moves.push([target, options]);
    },
    pickFolder: () => {},
  });
  dialog.open(conv.id);
  const buttons = () => requireAll(root, 'button');
  const byText = (text: string) => buttons().find(button => button.textContent?.includes(text))!;
  const click = (text: string) => byText(text).dispatchEvent(new Event('click'));
  expect(byText('Alpha').textContent).toContain('Saat ini');
  click('Alpha');
  click('Pindahkan');
  expect(moves).toEqual([]);

  click('Beta');
  await waitFor(() => Boolean(root.textContent?.includes('Ke Beta: /p/b')), true);
  expect(root.textContent).toContain('Izin: Tanya');
  click('Pindahkan');
  await waitFor(() => Boolean(root.textContent?.includes('Database terkunci.')), true);
  fail = false;
  click('Pindahkan');
  await waitFor(() => moves.length === 1, true);
  expect(moves[0]?.[0]).toBe('pb');
}));
