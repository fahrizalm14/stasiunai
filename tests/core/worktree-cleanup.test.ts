import { expect, test } from 'bun:test';
import { realpath, unlink, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { createConversation, createStore } from '../../src/ui/state.js';
import { createWorktrees, type WorktreesDeps } from '../../src/ui/worktrees.js';
import { MAX_WORKTREES } from '../../src/core/worktree-cleanup.js';
import {
  createWorktree, inspectRepo, readWorktreeSnapshot, removeWorktree, restoreWorktree, snapshotWorktree,
  worktreeExists, type RepoInfo,
} from '../../src/core/worktree.js';
import type { Platform } from '../../src/platform/contract.js';
import { inTemp } from '../temp.js';
import { mockExecResult, must } from '../platform/mock.js';

const git = (platform: Platform, cwd: string, ...args: string[]) => platform.proc.run('/usr/bin/git', [
  '-c', 'user.email=t@t', '-c', 'user.name=t', ...args,
], { cwd });

function sandboxPlatform(home: string): Platform {
  const base = createNodePlatform();
  return { ...base, fs: { ...base.fs, home: async () => home } };
}

async function initRepo(platform: Platform, root: string): Promise<{ repo: string; info: RepoInfo }> {
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await writeFile(`${repo}/note.md`, 'awal\n');
  await writeFile(`${repo}/hapus.txt`, 'hilang\n');
  await writeFile(`${repo}/.gitignore`, 'rahasia.txt\n');
  await git(platform, repo, 'add', '-A');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');
  return { repo, info: must(await inspectRepo(platform, repo), 'repo info') };
}

async function cleanupEnv(root: string, options: Partial<WorktreesDeps> = {}) {
  const platform = sandboxPlatform(root);
  const { repo, info } = await initRepo(platform, root);
  const store = createStore();
  const updates: Array<Record<string, unknown>> = [];
  const ended: Array<[string, unknown]> = [];
  const repoStore = {
    updateConversation: async (id: string, patch: Record<string, unknown>) => { updates.push({ id, ...patch }); return { id, ...patch }; },
    endAgentSessions: async (id: string, agents: unknown) => { ended.push([id, agents]); },
    countUncopiedArtifacts: async () => 0,
  };
  const worktrees = createWorktrees({
    store, getPlatform: () => platform, getRepo: () => repoStore, getChats: () => ({}),
    ...options,
  });
  const makeChat = async (id: string, { cwd = repo, pinned = false, updatedAt = Date.now() } = {}) => {
    const conv = createConversation({
      id, persisted: true, cwd, activeModel: 'sonnet', pinned, createdAt: updatedAt, updatedAt,
    });
    conv.messages.push({ id: `m-${id}`, role: 'user', createdAt: updatedAt, text: 'halo' });
    store.state.conversations.push(conv);
    expect((await worktrees.inspect(conv))?.root).toBe(repo);
    await worktrees.moveToWorktree(conv);
    return conv;
  };
  return { platform, repo, info, store, repoStore, updates, ended, worktrees, makeChat };
}

test('worktree snapshot captures commits, uncommitted edits and untracked files and restoreWorktree recovers them', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const { repo, info } = await initRepo(platform, root);
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-snapshot' });

  await writeFile(`${worktree.path}/note.md`, 'ubah-commit\n');
  await git(platform, worktree.path, 'add', 'note.md');
  await git(platform, worktree.path, 'commit', '-q', '-m', 'ubah');
  await writeFile(`${worktree.path}/note.md`, 'ubah-lokal\n');
  await unlink(`${worktree.path}/hapus.txt`);
  await writeFile(`${worktree.path}/baru.txt`, 'baru\n');
  await writeFile(`${worktree.path}/rahasia.txt`, 'jangan disimpan\n');

  const meta = await snapshotWorktree(platform, worktree);
  expect(meta).toMatchObject({ path: worktree.path, repo, base: info.head });
  expect(await platform.fs.exists(meta.metaPath)).toBe(true);
  expect(await platform.fs.exists(meta.bundlePath)).toBe(true);
  expect(await readWorktreeSnapshot(platform, worktree)).toMatchObject({ snapshot: meta.snapshot, head: meta.head });
  expect(meta.metaPath.startsWith(`${root}/.stasiunai/worktree-snapshots/`)).toBe(true);

  await removeWorktree(platform, worktree, { discardChanges: true });
  expect(await worktreeExists(platform, worktree)).toBe(false);
  await restoreWorktree(platform, worktree);
  expect(await worktreeExists(platform, worktree)).toBe(true);
  expect(await platform.fs.readText(`${worktree.path}/note.md`)).toBe('ubah-lokal\n');
  expect(await platform.fs.readText(`${worktree.path}/baru.txt`)).toBe('baru\n');
  expect(await platform.fs.exists(`${worktree.path}/hapus.txt`)).toBe(false);
  expect(await platform.fs.exists(`${worktree.path}/rahasia.txt`)).toBe(false);
  expect((await git(platform, worktree.path, 'rev-parse', 'HEAD')).stdout.trim()).toBe(meta.head);
  const status = (await git(platform, worktree.path, 'status', '--porcelain=v1')).stdout;
  expect(status).toContain(' M note.md');
  expect(status).toContain(' D hapus.txt');
  expect(status).toContain('?? baru.txt');
  expect(await readWorktreeSnapshot(platform, worktree)).toBeNull();
  const refs = await git(platform, repo, 'for-each-ref', 'refs/stasiunai', '--format=%(refname)');
  expect(refs.stdout.trim()).toBe('');
}));

test('a settled turn keeps the chat worktree, its session, and its folder until the chat is archived', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const env = await cleanupEnv(root);
  const conv = await env.makeChat('clean');
  const worktree = must(conv.worktree, 'worktree');
  const path = worktree.path;

  // A clean worktree survives its turn: the chat stays in it and no session is ended.
  expect(await env.worktrees.cleanupAfterTurn(conv)).toEqual({ removed: false, snapshot: false });
  expect(await worktreeExists(env.platform, worktree)).toBe(true);
  expect(conv.worktree?.path).toBe(path);
  expect(conv.cwd).toBe(path);
  expect(env.updates.filter(update => update.worktreePath === null)).toEqual([]);

  // Archiving a clean chat removes its worktree and returns it to the origin folder.
  conv.archived = true;
  expect(await env.worktrees.cleanupAfterTurn(conv)).toEqual({ removed: true, snapshot: false });
  expect(await worktreeExists(env.platform, { ...worktree, path })).toBe(false);
  expect(conv.worktree).toBeNull();
  expect(conv.cwd).toBe(env.repo);
  expect(env.updates.at(-1)).toMatchObject({ id: conv.id, worktreePath: null, worktreeBase: null, worktreeRepo: null });
}));

test('archiving snapshots a changed worktree and recover recreates it with the saved changes', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const env = await cleanupEnv(root);
  const clean = await env.makeChat('archive-clean');
  expect(await env.worktrees.cleanupArchived(clean)).toEqual({ removed: true, snapshot: false });
  expect(clean.worktree).toBeNull();
  expect(clean.cwd).toBe(env.repo);

  const changed = await env.makeChat('archive-changed');
  const changedWorktree = must(changed.worktree, 'changed worktree');
  const path = changedWorktree.path;
  await writeFile(`${path}/note.md`, 'perubahan arsip\n');
  await writeFile(`${path}/baru.txt`, 'file baru\n');

  const pinned = await env.makeChat('archive-pinned', { pinned: true });
  const pinnedWorktree = must(pinned.worktree, 'pinned worktree');
  await writeFile(`${pinnedWorktree.path}/note.md`, 'ubah\n');
  expect(await env.worktrees.cleanupArchived(pinned)).toEqual({ removed: false, snapshot: false });
  expect(await worktreeExists(env.platform, pinnedWorktree)).toBe(true);

  changed.archived = true;
  expect(await env.worktrees.cleanupArchived(changed)).toEqual({ removed: true, snapshot: true });
  expect(await env.platform.fs.exists(path)).toBe(false);
  expect(changed.worktree).toMatchObject({ path, repo: env.repo });
  expect(changed.worktreeMissing).toBe(true);
  expect(changed.worktreeSnapshot).toBe(true);
  expect(await env.worktrees.check(changed)).toBe(false);
  expect(changed.worktreeSnapshot).toBe(true);
  expect(await readWorktreeSnapshot(env.platform, changedWorktree)).not.toBeNull();

  await env.worktrees.recover(changed, 'recreate');
  expect(changed.worktreeMissing).toBe(false);
  expect(changed.worktreeSnapshot).toBe(false);
  expect(await env.platform.fs.readText(`${path}/note.md`)).toBe('perubahan arsip\n');
  expect(await env.platform.fs.readText(`${path}/baru.txt`)).toBe('file baru\n');
  expect(await readWorktreeSnapshot(env.platform, must(changed.worktree, 'changed worktree'))).toBeNull();
}));

test('a failed snapshot leaves a changed worktree and its files intact on archive', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const env = await cleanupEnv(root);
  const conv = await env.makeChat('snapshot-fail');
  const worktree = must(conv.worktree, 'worktree');
  await writeFile(`${worktree.path}/note.md`, 'jangan hilang\n');
  const realRun = env.platform.proc.run.bind(env.platform.proc);
  env.platform.proc.run = (cmd, args, opts) => {
    if (cmd === '/usr/bin/git' && args.includes('bundle') && args.includes('create')) {
      return Promise.resolve(mockExecResult({ code: 1, stderr: 'bundle gagal' }));
    }
    return realRun(cmd, args, opts);
  };
  expect(await env.worktrees.cleanupArchived(conv)).toEqual({ removed: false, snapshot: false });
  expect(await env.platform.fs.exists(worktree.path)).toBe(true);
  expect(await env.platform.fs.readText(`${worktree.path}/note.md`)).toBe('jangan hilang\n');
  expect(conv.worktreeMissing).toBeUndefined();
}));

test('archived clean worktrees with queued tasks stay missing and use stage B recovery choices', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const queued: Array<{ id: string; conversationId: string; context: { cwd: string } }> = [];
  const calls: Array<string[]> = [];
  const options: Partial<WorktreesDeps> = {
    hasQueuedWork: conv => queued.some(item => item.conversationId === conv.id),
    listQueued: (id, cwd) => queued.filter(item => item.conversationId === id && item.context.cwd === cwd),
    moveQueued: async (id, fromCwd, toCwd) => {
      const matching = queued.filter(item => item.conversationId === id && item.context.cwd === fromCwd);
      calls.push(['move', id, fromCwd, toCwd]);
      for (const item of matching) item.context.cwd = toCwd;
      return matching.length;
    },
    cancelQueuedAt: async (id, cwd) => {
      const matching = queued.filter(item => item.conversationId === id && item.context.cwd === cwd);
      calls.push(['cancel', id, cwd]);
      for (const item of matching) queued.splice(queued.indexOf(item), 1);
      return matching.length;
    },
  };
  const env = await cleanupEnv(root, options);
  const conv = await env.makeChat('archive-queued');
  const path = must(conv.worktree, 'worktree').path;
  queued.push({ id: 'task-1', conversationId: conv.id, context: { cwd: path } });

  expect(await env.worktrees.cleanupArchived(conv)).toEqual({ removed: true, snapshot: false });
  expect(await env.platform.fs.exists(path)).toBe(false);
  expect(conv.worktree).not.toBeNull();
  expect(conv.worktreeMissing).toBe(true);
  expect(conv.worktreeSnapshot).toBe(false);

  await expect(env.worktrees.recover(conv, 'project')).rejects.toThrow('Pilih pindahkan atau batalkan');
  expect(calls).toEqual([]);
  await env.worktrees.recover(conv, 'project', { queued: 'cancel' });
  expect(calls).toEqual([['cancel', conv.id, path]]);
  expect(conv.worktree).toBeNull();
  expect(conv.worktreeMissing).toBe(false);
  expect(conv.cwd).toBe(env.repo);
}));

test('the worktree limit evicts oldest non-pinned worktrees, snapshotting changed ones', () => inTemp(async rawRoot => {
  expect(MAX_WORKTREES).toBe(15);
  const root = await realpath(rawRoot);
  const env = await cleanupEnv(root, { maxWorktrees: 2 });
  const pinned = await env.makeChat('a-pinned', { pinned: true, updatedAt: 10 });
  const pinnedWorktree = must(pinned.worktree, 'pinned worktree');
  const clean = await env.makeChat('b-clean', { updatedAt: 20 });
  const cleanPath = must(clean.worktree, 'clean worktree').path;
  const changed = await env.makeChat('c-changed', { updatedAt: 30 });
  const changedPath = must(changed.worktree, 'changed worktree').path;
  await writeFile(`${changedPath}/note.md`, 'sebelum dibuang\n');
  const newest = await env.makeChat('d-newest', { updatedAt: 40 });
  const newestWorktree = must(newest.worktree, 'newest worktree');

  expect(await worktreeExists(env.platform, pinnedWorktree)).toBe(true);
  expect(clean.worktree).toBeNull();
  expect(clean.cwd).toBe(env.repo);
  expect(await env.platform.fs.exists(cleanPath)).toBe(false);
  expect(await env.platform.fs.exists(changedPath)).toBe(false);
  expect(changed.worktree).not.toBeNull();
  expect(changed.worktreeMissing).toBe(true);
  expect(changed.worktreeSnapshot).toBe(true);
  expect(await worktreeExists(env.platform, newestWorktree)).toBe(true);

  await env.worktrees.recover(changed, 'recreate');
  expect(await env.platform.fs.readText(`${changedPath}/note.md`)).toBe('sebelum dibuang\n');
}));

test('a failed worktree removal restores the saved snapshot into the changed folder', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const env = await cleanupEnv(root);
  const conv = await env.makeChat('remove-fail');
  const worktree = must(conv.worktree, 'worktree');
  const path = worktree.path;
  await writeFile(`${path}/note.md`, 'tetap aman\n');
  const realRun = env.platform.proc.run.bind(env.platform.proc);
  env.platform.proc.run = (cmd, args, opts) => {
    if (cmd === '/usr/bin/git' && args.includes('worktree') && args.includes('remove')) {
      return Promise.resolve(mockExecResult({ code: 1, stderr: 'hapus gagal' }));
    }
    return realRun(cmd, args, opts);
  };
  expect(await env.worktrees.cleanupArchived(conv)).toEqual({ removed: false, snapshot: false });
  expect(await env.platform.fs.exists(path)).toBe(true);
  expect(await env.platform.fs.readText(`${path}/note.md`)).toBe('tetap aman\n');
  expect(await readWorktreeSnapshot(env.platform, worktree)).toBeNull();
  expect(conv.worktreeMissing).toBeUndefined();
}));
