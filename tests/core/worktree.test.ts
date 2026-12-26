import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import type { Platform } from '../../src/platform/contract.js';
import type { BackgroundEvent } from '../../src/core/background-work.js';
import { must } from '../platform/mock.js';
import { inTemp } from '../temp.js';
import {
  createWorktree, inspectRepo, removalBlocks, removeWorktree, restoreWorktree, worktreeExists, worktreeName,
} from '../../src/core/worktree.js';

const git = (platform: Platform, cwd: string, ...args: string[]) => platform.proc.run('/usr/bin/git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });

/** Node platform whose home is the temporary folder, so worktrees stay inside the test sandbox. */
function sandboxPlatform(home: string): Platform {
  const base = createNodePlatform();
  return { ...base, fs: { ...base.fs, home: async () => home } };
}

/** Background step fixture carrying the extra adapter `state` field. */
const bgEvent = (key: string, state: string): BackgroundEvent =>
  ({ kind: 'tool', title: 'Subagen', key, background: true, state }) as BackgroundEvent;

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
  const info = must(await inspectRepo(platform, repo), 'repo info');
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
  let ready: Platform | null = null;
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
  const updates: Array<Record<string, unknown>> = [];
  const ended: string[][] = [];
  const repoStore = {
    updateConversation: async (_id: string, patch: Record<string, unknown>) => updates.push(patch),
    endAgentSessions: async (_id: string, agents: string[]) => ended.push(agents),
    countUncopiedArtifacts: async () => 0,
  };
  let queued = 1;
  const changes: string[] = [];
  const worktrees = createWorktrees({
    store, getPlatform: () => platform, getRepo: () => repoStore, getChats: () => ({}),
    hasQueuedWork: () => queued > 0, onWorkdirChange: conv => changes.push(conv.cwd),
  });
  const conv = store.getActiveConversation();
  conv.persisted = true;
  conv.cwd = repo;
  conv.messages.push({ id: 'm1', role: 'user', text: 'halo', createdAt: 0 });
  conv.sessions = { claude: 'c-1', codex: 'x-1' };
  expect((await worktrees.inspect(conv))?.root).toBe(repo);

  // Queued work still uses the current folder.
  await expect(worktrees.moveToWorktree(conv)).rejects.toThrow('Tunggu');
  queued = 0;
  await worktrees.moveToWorktree(conv);
  const movedWorktree = must(conv.worktree, 'conv.worktree');
  expect(conv.cwd).toBe(movedWorktree.path);
  expect(await worktreeExists(platform, movedWorktree)).toBe(true);
  expect(conv.sessions).toEqual({ codex: 'x-1' });
  expect(ended).toEqual([['claude']]);
  expect(updates[0].worktreePath).toBe(movedWorktree.path);

  conv.sessions.claude = 'c-2';
  expect(await worktrees.remove(conv)).toEqual([]);
  expect(conv.worktree).toBeNull();
  expect(conv.cwd).toBe(repo);
  expect(conv.sessions).toEqual({ codex: 'x-1' });
  expect(ended).toHaveLength(2);
  expect(changes).toHaveLength(2);
}));

test('background subtasks keep a worktree busy until they settle without blocking unrelated folders', () => inTemp(async rawRoot => {
  const { createWorktrees } = await import('../../src/ui/worktrees.js');
  const { createStore, createConversation } = await import('../../src/ui/state.js');
  const root = await realpath(rawRoot);
  const base = sandboxPlatform(root);
  const platform = base;
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await writeFile(`${repo}/a.md`, 'a\n');
  await git(platform, repo, 'add', 'a.md');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');

  const store = createStore();
  const worktrees = createWorktrees({
    store, getPlatform: () => platform,
    getRepo: () => ({ updateConversation: async () => {}, endAgentSessions: async () => {}, countUncopiedArtifacts: async () => 0 }),
    getChats: () => ({}),
  });
  const chatIn = async (id: string) => {
    const conv = createConversation({ id, persisted: true, cwd: repo, activeModel: 'sonnet' });
    conv.messages.push({ id: `m-${id}`, role: 'user', text: 'halo', createdAt: 0 });
    store.state.conversations.push(conv);
    expect((await worktrees.inspect(conv))?.root).toBe(repo);
    await worktrees.moveToWorktree(conv);
    return conv;
  };
  const a = await chatIn('chat-a');
  const b = await chatIn('chat-b');
  const aWorktree = must(a.worktree, 'a.worktree');
  const start = (owner: string, conv: typeof a, cwd: string, key = 'task-1') => store.backgroundWork.start({
    owner, conversationId: conv.id, cwd, event: bgEvent(key, 'running'),
  });
  const settle = (owner: string, key = 'task-1') => store.backgroundWork.settle(owner, bgEvent(key, 'done'));

  start('turn-a', a, aWorktree.path);
  expect(worktrees.busy(a)).toBe(true);
  expect(await worktrees.blocks(a)).toContain('Masih ada tugas yang memakai worktree ini.');
  expect(await worktrees.remove(a)).toEqual(['Masih ada tugas yang memakai worktree ini.']);
  expect(await worktreeExists(platform, aWorktree)).toBe(true);
  // A subtask in chat A's worktree does not block chat B's separate worktree.
  expect(await worktrees.remove(b)).toEqual([]);

  // A stale callback from an older owner cannot clear the new owner's claim.
  store.backgroundWork.clearOwner('turn-a');
  start('turn-a2', a, aWorktree.path);
  settle('turn-a');
  expect(store.backgroundWork.usesFolder(aWorktree.path)).toBe(true);
  expect(await worktrees.remove(a)).toEqual(['Masih ada tugas yang memakai worktree ini.']);
  settle('turn-a2');
  expect(await worktrees.remove(a)).toEqual([]);

  // Moving an ongoing chat waits for its background subtask too.
  const c = createConversation({ id: 'chat-c', persisted: true, cwd: repo, activeModel: 'sonnet' });
  c.messages.push({ id: 'm-c', role: 'user', text: 'halo', createdAt: 0 });
  store.state.conversations.push(c);
  expect((await worktrees.inspect(c))?.root).toBe(repo);
  start('turn-c', c, repo);
  await expect(worktrees.moveToWorktree(c)).rejects.toThrow('Tunggu');
  settle('turn-c');
  await worktrees.moveToWorktree(c);
  expect(c.cwd).toBe(must(c.worktree, 'c.worktree').path);
}));

test('a background subtask starting during removal re-checks ownership before git removes the folder', () => inTemp(async rawRoot => {
  const { createWorktrees } = await import('../../src/ui/worktrees.js');
  const { createStore, createConversation } = await import('../../src/ui/state.js');
  const root = await realpath(rawRoot);
  const base = sandboxPlatform(root);
  const repo = `${root}/repo`;
  await base.fs.mkdirp(repo);
  await git(base, repo, 'init', '-q');
  await writeFile(`${repo}/a.md`, 'a\n');
  await git(base, repo, 'add', 'a.md');
  await git(base, repo, 'commit', '-q', '-m', 'awal');

  const store = createStore();
  const chat = createConversation({ id: 'chat-race', persisted: true, cwd: repo, activeModel: 'sonnet' });
  chat.messages.push({ id: 'm-1', role: 'user', text: 'halo', createdAt: 0 });
  store.state.conversations.push(chat);
  let armed = false;
  let homeCalls = 0;
  const platform = {
    ...base,
    fs: {
      ...base.fs,
      async home() {
        homeCalls += 1;
        if (armed && homeCalls === 1) {
          store.backgroundWork.start({
            owner: 'late', conversationId: chat.id, cwd: must(chat.worktree, 'chat.worktree').path,
            event: bgEvent('late-task', 'running'),
          });
        }
        return root;
      },
    },
  };
  const worktrees = createWorktrees({
    store, getPlatform: () => platform,
    getRepo: () => ({ updateConversation: async () => {}, endAgentSessions: async () => {}, countUncopiedArtifacts: async () => 0 }),
    getChats: () => ({}),
  });
  expect((await worktrees.inspect(chat))?.root).toBe(repo);
  await worktrees.moveToWorktree(chat);

  armed = true;
  homeCalls = 0;
  expect(await worktrees.remove(chat)).toEqual(['Masih ada tugas yang memakai worktree ini.']);
  const chatWorktree = must(chat.worktree, 'chat.worktree');
  expect(await worktreeExists(base, chatWorktree)).toBe(true);

  store.backgroundWork.settle('late', bgEvent('late-task', 'done'));
  expect(await worktrees.remove(chat)).toEqual([]);
  expect(chat.worktree).toBeNull();
}));

test('recovering a missing worktree recreates it in place and holds queued work until a decision', () => inTemp(async rawRoot => {
  const { createWorktrees } = await import('../../src/ui/worktrees.js');
  const { createStore, createConversation } = await import('../../src/ui/state.js');
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await writeFile(`${repo}/a.md`, 'a\n');
  await git(platform, repo, 'add', 'a.md');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');

  const store = createStore();
  const updates: Array<Record<string, unknown>> = [];
  const calls: unknown[][] = [];
  const changes: string[] = [];
  const queued: Array<{ id: string; conversationId: string; context: { cwd: string } }> = [];
  const repoStore = {
    updateConversation: async (id: string, patch: Record<string, unknown>) => { updates.push(patch); return { id, ...patch }; },
    endAgentSessions: async () => {},
    countUncopiedArtifacts: async () => 0,
  };
  const worktrees = createWorktrees({
    store, getPlatform: () => platform, getRepo: () => repoStore, getChats: () => ({}),
    hasQueuedWork: () => queued.length > 0,
    onWorkdirChange: conv => changes.push(conv.cwd),
    listQueued: (id: string, cwd: string) => queued.filter(item => item.conversationId === id && item.context.cwd === cwd),
    moveQueued: async (id: string, fromCwd: string, toCwd: string) => {
      const matching = queued.filter(item => item.conversationId === id && item.context.cwd === fromCwd);
      calls.push(['move', id, fromCwd, toCwd]);
      for (const item of matching) item.context.cwd = toCwd;
      return matching.length;
    },
    cancelQueuedAt: async (id: string, cwd: string) => {
      const matching = queued.filter(item => item.conversationId === id && item.context.cwd === cwd);
      calls.push(['cancel', id, cwd]);
      for (const item of matching) queued.splice(queued.indexOf(item), 1);
      return matching.length;
    },
  });
  const conv = createConversation({ id: 'chat-recover', persisted: true, cwd: repo, activeModel: 'sonnet' });
  conv.messages.push({ id: 'm-recover', role: 'user', text: 'halo', createdAt: 0 });
  store.state.conversations.push(conv);
  expect((await worktrees.inspect(conv))?.root).toBe(repo);
  await worktrees.moveToWorktree(conv);
  const worktree = must(conv.worktree, 'conv.worktree');
  const worktreePath = worktree.path;
  queued.push(
    { id: 't1', conversationId: conv.id, context: { cwd: worktreePath } },
    { id: 't2', conversationId: conv.id, context: { cwd: worktreePath } },
  );
  await removeWorktree(platform, worktree);
  expect(await worktreeExists(platform, worktree)).toBe(false);
  expect(await worktrees.check(conv)).toBe(false);
  expect(conv.worktreeMissing).toBe(true);

  // Origin needs an explicit decision while queued work still points to the old worktree.
  const changesBefore = changes.length;
  await expect(worktrees.recover(conv, 'project')).rejects.toThrow('Pilih pindahkan atau batalkan');
  expect(conv.worktree).not.toBeNull();
  expect(conv.cwd).toBe(worktreePath);
  expect(conv.worktreeMissing).toBe(true);
  expect(changes).toHaveLength(changesBefore);
  expect(calls).toEqual([]);

  // Recreate keeps the original worktree cwd and resumes only after the folder exists.
  await worktrees.recover(conv, 'recreate');
  expect(await worktreeExists(platform, must(conv.worktree, 'conv.worktree'))).toBe(true);
  expect(conv.worktreeMissing).toBe(false);
  expect(conv.cwd).toBe(worktreePath);
  expect(changes.at(-1)).toBe(worktreePath);
  expect(calls).toEqual([]);
  expect(queued.map(item => item.context.cwd)).toEqual([worktreePath, worktreePath]);

  // Cancel removes only the matching queued work and detaches with the recorded old path.
  await removeWorktree(platform, must(conv.worktree, 'conv.worktree'));
  expect(await worktrees.check(conv)).toBe(false);
  await worktrees.recover(conv, 'project', { queued: 'cancel' });
  expect(calls).toEqual([['cancel', conv.id, worktreePath]]);
  expect(queued).toHaveLength(0);
  expect(conv.worktree).toBeNull();
  expect(conv.worktreeMissing).toBe(false);
  expect(conv.cwd).toBe(repo);
  expect(updates.at(-1)).toMatchObject({ worktreePath: null, folderPath: repo });
  expect(changes.at(-1)).toBe(repo);
}));
