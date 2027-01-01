import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import type { ExecResult, Platform } from '../../src/platform/contract.js';
import { createRightPanel } from '../../src/ui/right-panel.js';
import { remoteProjects } from '../../src/ui/remote-model-choice.js';
import { hasMultipleFolders, runningChatsIn } from '../../src/ui/repo-targets.js';
import type { AppState, Conversation, Project } from '../../src/ui/state.js';
import { inTemp } from '../temp.js';
import { requireAll, requireElement, requireMatch, waitFor, withDOM, type TestElement } from './dom-fixture.js';
import { conversationFixture, partial } from './partial-fixtures.js';

const host = createNodePlatform();
let pending = 0;
const base: Platform = { ...host, proc: { ...host.proc, run: async (...args) => {
  pending += 1;
  try { return await host.proc.run(...args); } finally { pending -= 1; }
} } };
/** The panel keeps loading diffs after its list renders. Let it finish while the test DOM and repos still exist. */
async function settle() {
  const deadline = Date.now() + 4_000;
  for (let quiet = 0; quiet < 5 && Date.now() < deadline; quiet = pending ? 0 : quiet + 1) await Bun.sleep(5);
  expect(pending).toBe(0);
}
const git = async (cwd: string, ...args: string[]) => {
  const res = await base.proc.run('/usr/bin/git', args, { cwd });
  if (res.code !== 0) throw new Error(res.stderr);
  return res.stdout.trim();
};

async function repo(root: string, name: string): Promise<string> {
  const dir = `${root}/${name}`;
  await base.fs.mkdirp(dir);
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.email', 't@t');
  await git(dir, 'config', 'user.name', 't');
  await writeFile(`${dir}/a.txt`, 'a\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', `awal ${name}`);
  await writeFile(`${dir}/${name}.txt`, 'baru\n');
  return dir;
}

const PLAIN = '/usr/share';
function chatIn(paths: string[], fields: Partial<Conversation> = {}) {
  const folders = paths.map((path, position) => ({
    id: `f${position}`, projectId: 'p1', name: path.slice(path.lastIndexOf('/') + 1), path, canonicalPath: path, position, primary: position === 0,
  }));
  const project = partial<Project>({ id: 'p1', name: 'Proyek', path: paths[0], folders });
  const conv = conversationFixture({
    id: 'chat', title: 'Ubah dua repo', projectId: 'p1', cwd: paths[0], messages: [{ role: 'user', text: 'Halo' }],
    scopeLocations: folders.map(folder => ({
      folderId: folder.id, originPath: folder.path, workingPath: folder.path, mode: 'local' as const, position: folder.position,
      sourceBranch: 'main', gitBaseHead: null, worktreePath: null, snapshotRef: null, pullRequestUrls: [],
    })),
  });
  return { project, conv: Object.assign(conv, fields) };
}

function openPanel(root: HTMLElement, project: Project, platform: Platform = base, users: () => string[] = () => []) {
  const shell = document.createElement('div');
  root.append(shell);
  const panel = createRightPanel({ shell, getPlatform: () => platform, getProject: () => project, checkoutUsers: users });
  shell.append(panel.el);
  return { shell, panel };
}
const byRepo = (root: ParentNode, selector: string, id: string) =>
  requireMatch(root, selector, item => item.dataset.repo === id);
const row = (shell: HTMLElement, id: string) => byRepo(shell, '.panel-repo-row', id);
const click = (el: Element) => el.dispatchEvent(new Event('click'));
const button = (root: ParentNode, label: string) => {
  const found = requireAll(root, 'button').find(item => item.textContent === label);
  if (!found) throw new Error(`Button not found: ${label}`);
  return found;
};

test('Changes and Git Graph follow the selected repo, and plain folders offer no Git actions', () => withDOM(root => inTemp(async raw => {
  const dir = await realpath(raw);
  const [web, api] = [await repo(dir, 'web'), await repo(dir, 'api')];
  const { project, conv } = chatIn([web, api, PLAIN]);
  const { shell, panel } = openPanel(root, project);
  panel.setConversation(conv);
  panel.setOpen(true);
  panel.setTab('changes');

  await waitFor(() => shell.querySelectorAll('.panel-repo-count').length, 2);
  expect(row(shell, 'f0').textContent).toContain('main');
  expect(row(shell, 'f2').textContent).toContain('Bukan repo Git');
  expect(row(shell, 'f2').querySelector('.panel-repo-menu')).toBeNull();
  const changes = () => shell.textContent ?? '';
  await waitFor(() => changes().includes('web.txt'), true);
  expect(changes()).not.toContain('api.txt');

  click(requireElement(row(shell, 'f1'), '.panel-repo-select'));
  await waitFor(() => changes().includes('api.txt'), true);
  expect(changes()).not.toContain('web.txt');
  expect(requireElement(row(shell, 'f1'), '.panel-repo-select').getAttribute('aria-pressed')).toBe('true');

  panel.setTab('graph');
  await waitFor(() => shell.querySelector('.git-graph-subject')?.textContent, 'awal api');
  await settle();
})), 20_000);

test('commit all waits for review, shows a partial failure, and retries only the failed repo', () => withDOM(root => inTemp(async raw => {
  const dir = await realpath(raw);
  const [web, api] = [await repo(dir, 'web'), await repo(dir, 'api')];
  const commits = async (path: string) => Number(await git(path, 'rev-list', '--count', 'HEAD'));
  let blocked = true;
  const platform: Platform = { ...base, proc: { ...base.proc, run: async (bin, args, opts): Promise<ExecResult> => (
    blocked && args.includes('commit') && (opts?.cwd === api || args.includes(api))
      ? { code: 1, stdout: '', stderr: 'hook menolak', signal: null, truncated: false }
      : base.proc.run(bin, args, opts)) } };
  const { project, conv } = chatIn([web, api]);
  const { shell, panel } = openPanel(root, project, platform);
  panel.setConversation(conv);
  panel.setOpen(true);
  panel.setTab('changes');
  await waitFor(() => shell.querySelectorAll('.panel-repo-count').length, 2);

  click(button(shell, 'Commit semua…'));
  const dialog = requireElement(shell, '.repo-review-dialog');
  await waitFor(() => dialog.querySelectorAll('.repo-review-row').length, 2);
  expect(dialog.textContent).toContain('web.txt');
  expect([await commits(web), await commits(api)]).toEqual([1, 1]);

  for (const item of requireAll<TestElement & HTMLTextAreaElement>(dialog, '.repo-review-row')) {
    const field = item.querySelector<HTMLTextAreaElement>('textarea') ?? item.querySelector<HTMLInputElement>('input');
    if (!field) throw new Error('Message field missing');
    field.value = `ubah ${item.dataset.repo}`;
    field.dispatchEvent(new Event('input'));
  }
  const status = (id: string) => byRepo(dialog, '.repo-review-row', id).dataset.status;
  click(button(dialog, 'Commit'));
  await waitFor(() => status('f1'), 'failed');
  expect(status('f0')).toBe('done');
  expect(dialog.textContent).toContain('hook menolak');
  expect([await commits(web), await commits(api)]).toEqual([2, 1]);

  blocked = false;
  await waitFor(() => button(dialog, 'Coba lagi').disabled, false);
  click(button(dialog, 'Coba lagi'));
  await waitFor(() => status('f1'), 'done');
  expect([await commits(web), await commits(api)]).toEqual([2, 2]);
  await settle();
})), 20_000);

test('a chat with one folder keeps the panel without a repo list', () => withDOM(root => inTemp(async raw => {
  const web = await repo(await realpath(raw), 'web');
  const { project, conv } = chatIn([web]);
  const { shell, panel } = openPanel(root, project);
  panel.setConversation(conv);
  panel.setOpen(true);
  panel.setTab('changes');
  await waitFor(() => (shell.textContent ?? '').includes('web.txt'), true);
  expect(requireElement(shell, '.panel-repos').hidden).toBe(true);
  expect(requireAll(shell, '.panel-repo-picker').every(item => item.hidden)).toBe(true);
  await settle();
})), 20_000);

test('running chats are found by every folder they work in', () => {
  const { project, conv } = chatIn(['/w/web', '/w/api'], { running: true });
  const idle = chatIn(['/w/web']).conv;
  expect(runningChatsIn('/w/api', [conv, idle], [project])).toEqual(['Ubah dua repo']);
  expect(runningChatsIn('/w/lain', [conv, idle], [project])).toEqual([]);
  expect(hasMultipleFolders(project)).toBe(true);
});

test('a phone sees no Git worktree option for a project with several folders', () => {
  const state = partial<AppState>({ projects: [chatIn(['/w/web', '/w/api']).project, chatIn(['/w/satu']).project] });
  expect(remoteProjects(state, () => 'main').map(project => project.git)).toEqual([undefined, { label: 'main' }]);
});
