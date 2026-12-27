// Issue #240: git-ignored files are not part of any snapshot, so removing a worktree must not lose them silently.

import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import type { Platform } from '../../src/platform/contract.js';
import { createWorktreeCleanup, type CleanupConversation } from '../../src/core/worktree-cleanup.js';
import { createWorktree, inspectRepo, worktreeExists, type Worktree } from '../../src/core/worktree.js';
import { importantIgnoredFiles } from '../../src/core/worktree-ignored.js';
import { inTemp } from '../temp.js';
import { must } from '../platform/mock.js';

async function setup(rawRoot: string, ignoredFile: string) {
  const root = await realpath(rawRoot);
  const base = createNodePlatform();
  const platform: Platform = { ...base, fs: { ...base.fs, home: async () => root } };
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  const git = (...args: string[]) => platform.proc.run('/usr/bin/git', [
    '-c', 'user.email=t@t', '-c', 'user.name=t', ...args,
  ], { cwd: repo });
  await git('init', '-q');
  await writeFile(`${repo}/.gitignore`, 'lokal/\nnode_modules/\n');
  await git('add', '-A');
  await git('commit', '-q', '-m', 'awal');
  const info = must(await inspectRepo(platform, repo), 'repo info');
  const worktree: Worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-ignored' });
  await platform.fs.mkdirp(`${worktree.path}/${ignoredFile.slice(0, ignoredFile.lastIndexOf('/'))}`);
  await writeFile(`${worktree.path}/${ignoredFile}`, 'hasil\n');

  const conv: CleanupConversation = { id: 'chat-ignored', archived: true, worktree, updatedAt: 1 };
  const cleanup = createWorktreeCleanup({
    store: { state: { conversations: [conv] } }, getPlatform: () => platform, getRepo: () => null,
  });
  return { platform, repo, worktree, conv, cleanup };
}

test('archiving keeps a worktree that holds important ignored files', () => inTemp(async root => {
  const { platform, worktree, conv, cleanup } = await setup(root, 'lokal/hasil.txt');
  await cleanup.cleanupArchived(conv);
  expect(await platform.fs.exists(`${worktree.path}/lokal/hasil.txt`)).toBe(true);
}), 30_000);

test('the worktree limit keeps a worktree that holds important ignored files', () => inTemp(async root => {
  const { platform, worktree, cleanup } = await setup(root, 'lokal/hasil.txt');
  await cleanup.enforceLimit({ max: 0 });
  expect(await platform.fs.exists(`${worktree.path}/lokal/hasil.txt`)).toBe(true);
}), 30_000);

test('a worktree whose only ignored files are installed dependencies is still cleaned up', () => inTemp(async root => {
  const { platform, worktree, conv, cleanup } = await setup(root, 'node_modules/paket/index.js');
  expect(await cleanup.cleanupArchived(conv)).toEqual({ removed: true, snapshot: false });
  expect(await worktreeExists(platform, worktree)).toBe(false);
}), 30_000);

test('only regenerable folders are left out of the important ignored files', () => inTemp(async root => {
  const { platform, worktree } = await setup(root, 'lokal/hasil.txt');
  for (const folder of ['node_modules', 'dist', 'build', 'target', '.next', '.venv', '__pycache__']) {
    await platform.fs.mkdirp(`${worktree.path}/lokal/${folder}`);
    await writeFile(`${worktree.path}/lokal/${folder}/x`, 'x');
  }
  // A plain file that only shares a folder name is user data.
  await platform.fs.mkdirp(`${worktree.path}/lokal/sub`);
  await writeFile(`${worktree.path}/lokal/sub/build`, 'x');
  expect((await importantIgnoredFiles(platform, worktree)).sort()).toEqual(['lokal/hasil.txt', 'lokal/sub/build']);
}), 30_000);

test('a .worktreeinclude file counts only once it differs from the origin', () => inTemp(async root => {
  const { platform, repo, worktree } = await setup(root, 'lokal/config.txt');
  await writeFile(`${repo}/.worktreeinclude`, 'lokal/config.txt\n');
  await platform.fs.mkdirp(`${repo}/lokal`);
  await writeFile(`${repo}/lokal/config.txt`, 'hasil\n');
  expect(await importantIgnoredFiles(platform, worktree)).toEqual([]);
  await writeFile(`${worktree.path}/lokal/config.txt`, 'diubah\n');
  expect(await importantIgnoredFiles(platform, worktree)).toEqual(['lokal/config.txt']);
}), 30_000);

test('manual removal deletes ignored files only after their names were accepted', () => inTemp(async root => {
  const { createWorktrees } = await import('../../src/ui/worktrees.js');
  const { createStore } = await import('../../src/ui/state.js');
  const { platform, repo, worktree } = await setup(root, 'lokal/hasil.txt');
  const store = createStore();
  const worktrees = createWorktrees({
    store, getPlatform: () => platform, getChats: () => ({}),
    getRepo: () => ({
      updateConversation: async () => {}, endAgentSessions: async () => {}, countUncopiedArtifacts: async () => 0,
    }),
  });
  const conv = store.getActiveConversation();
  conv.persisted = true;
  conv.cwd = worktree.path;
  conv.worktree = worktree;

  expect(await worktrees.ignoredFiles(conv)).toEqual(['lokal/hasil.txt']);
  expect(await worktrees.remove(conv)).toHaveLength(1);
  // A file that appeared after the list was shown has not been accepted.
  await writeFile(`${worktree.path}/lokal/baru.txt`, 'baru\n');
  expect(await worktrees.remove(conv, { acceptedIgnored: ['lokal/hasil.txt'] })).toHaveLength(1);
  expect(await worktreeExists(platform, worktree)).toBe(true);

  expect(await worktrees.remove(conv, { acceptedIgnored: await worktrees.ignoredFiles(conv) })).toEqual([]);
  expect(await worktreeExists(platform, worktree)).toBe(false);
  expect(conv.cwd).toBe(repo);
}), 30_000);
