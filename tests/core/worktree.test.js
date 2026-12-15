import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';
import {
  createWorktree, inspectRepo, removalBlocks, removeWorktree, restoreWorktree, worktreeExists, worktreeName,
} from '../../src/core/worktree.js';

const git = (platform, cwd, ...args) => platform.proc.run('/usr/bin/git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });

/** Node platform whose home is the temporary folder, so worktrees stay inside the test sandbox. */
function sandboxPlatform(home) {
  const base = createNodePlatform();
  return { ...base, fs: { ...base.fs, home: async () => home } };
}

test('worktree name is filesystem-safe and per conversation', () => {
  expect(worktreeName('a1b2-c3/../x', '/Users/x/My Repo')).toBe('My_Repo-a1b2-c3x');
});

test('two chats edit the same file in separate worktrees and removal is guarded', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await writeFile(`${repo}/note.md`, 'awal\n');
  await git(platform, repo, 'add', 'note.md');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');
  const info = await inspectRepo(platform, repo);
  expect(info).toMatchObject({ root: repo, label: expect.stringContaining('awal') });

  const a = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-a' });
  const b = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-b' });
  expect(a.path.startsWith(`${root}/.stasiunai/worktrees/`)).toBe(true);
  await writeFile(`${a.path}/note.md`, 'versi A\n');
  await writeFile(`${b.path}/note.md`, 'versi B\n');
  expect(await platform.fs.readText(`${a.path}/note.md`)).toBe('versi A\n');
  expect(await platform.fs.readText(`${b.path}/note.md`)).toBe('versi B\n');
  expect(await platform.fs.readText(`${repo}/note.md`)).toBe('awal\n');

  expect(await removalBlocks(platform, a, { running: true, uncopiedArtifacts: 1 })).toEqual(['running', 'dirty', 'artifacts']);
  await git(platform, a.path, 'commit', '-q', '-am', 'A');
  expect(await removalBlocks(platform, a)).toEqual(['unique-commits']);
  await expect(removeWorktree(platform, b)).rejects.toThrow();
  expect(await worktreeExists(platform, b)).toBe(true);

  await git(platform, b.path, 'checkout', '-q', '--', 'note.md');
  expect(await removalBlocks(platform, b)).toEqual([]);
  await removeWorktree(platform, b);
  expect(await worktreeExists(platform, b)).toBe(false);
  await restoreWorktree(platform, b);
  expect(await platform.fs.readText(`${b.path}/note.md`)).toBe('awal\n');
  await expect(removeWorktree(platform, { ...b, path: repo })).rejects.toThrow('Hanya worktree StasiunAI');
}));

test('a draft chat in any Git folder is offered a worktree once the platform is ready', () => inTemp(async rawRoot => {
  const { createWorktrees } = await import('../../src/ui/worktrees.js');
  const { createStore } = await import('../../src/ui/state.js');
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await writeFile(`${repo}/a.md`, 'a\n');
  await git(platform, repo, 'add', 'a.md');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');

  const store = createStore();
  let ready = null;
  const worktrees = createWorktrees({ store, getPlatform: () => ready, getRepo: () => null, getChats: () => null });
  const conv = store.getActiveConversation();
  conv.cwd = repo;
  expect(await worktrees.inspect(conv)).toBeNull();
  expect(conv.gitBaseFor).toBeUndefined();
  ready = platform;
  expect((await worktrees.inspect(conv))?.root).toBe(repo);
  expect(conv.gitBase?.label).toContain('awal');
  conv.cwd = root.split('/').slice(0, -1).join('/') || '/';
  await worktrees.inspect(conv);
  expect(conv.gitBaseFor === conv.cwd || conv.gitBaseFor === undefined).toBe(true);
}));

test('an ongoing chat moves into a worktree and back, ending only its Claude session', () => inTemp(async rawRoot => {
  const { createWorktrees } = await import('../../src/ui/worktrees.js');
  const { createStore } = await import('../../src/ui/state.js');
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await writeFile(`${repo}/a.md`, 'a\n');
  await git(platform, repo, 'add', 'a.md');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');

  const store = createStore();
  const updates = [];
  const ended = [];
  const repoStore = {
    updateConversation: async (id, patch) => updates.push(patch),
    endAgentSessions: async (id, agents) => ended.push(agents),
    countUncopiedArtifacts: async () => 0,
  };
  let queued = 1;
  const changes = [];
  const worktrees = createWorktrees({
    store, getPlatform: () => platform, getRepo: () => repoStore, getChats: () => ({}),
    hasQueuedWork: () => queued > 0, onWorkdirChange: conv => changes.push(conv.cwd),
  });
  const conv = store.getActiveConversation();
  conv.persisted = true;
  conv.cwd = repo;
  conv.messages.push({ id: 'm1', role: 'user', text: 'halo' });
  conv.sessions = { claude: 'c-1', codex: 'x-1' };
  expect((await worktrees.inspect(conv))?.root).toBe(repo);

  // Queued work still uses the current folder.
  await expect(worktrees.moveToWorktree(conv)).rejects.toThrow('Tunggu');
  queued = 0;
  await worktrees.moveToWorktree(conv);
  expect(conv.cwd).toBe(conv.worktree.path);
  expect(await worktreeExists(platform, conv.worktree)).toBe(true);
  expect(conv.sessions).toEqual({ codex: 'x-1' });
  expect(ended).toEqual([['claude']]);
  expect(updates[0].worktreePath).toBe(conv.worktree.path);

  conv.sessions.claude = 'c-2';
  expect(await worktrees.remove(conv)).toEqual([]);
  expect(conv.worktree).toBeNull();
  expect(conv.cwd).toBe(repo);
  expect(conv.sessions).toEqual({ codex: 'x-1' });
  expect(ended).toHaveLength(2);
  expect(changes).toHaveLength(2);
}));
