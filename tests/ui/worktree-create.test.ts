import { expect, test } from 'bun:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { openStore } from '../../src/core/store/repo.js';
import { createConversationService } from '../../src/core/conversations.js';
import { worktreeName } from '../../src/core/worktree.js';
import { createConversation, createStore, type Project } from '../../src/ui/state.js';
import { createWorktrees } from '../../src/ui/worktrees.js';
import { ensureStoredConversation } from '../../src/ui/turns.js';
import { withStoreDir } from '../store/fixture.js';
import type { Platform } from '../../src/platform/contract.js';

const nodePlatform = createNodePlatform();
const git = (platform: Platform, cwd: string, ...args: string[]) => platform.proc.run('/usr/bin/git', [
  '-c', 'user.email=t@t', '-c', 'user.name=t', ...args,
], { cwd });

/** Real Git repo and SQLite store in a sandbox home, with switchable failure points. */
async function createEnv(dir: string) {
  const home = await realpath(dir);
  const faults = { update: false, remove: false };
  const platform: Platform = {
    ...nodePlatform,
    fs: { ...nodePlatform.fs, home: async () => home },
    proc: {
      ...nodePlatform.proc,
      run: (cmd, args, opts) => faults.remove && args.includes('worktree') && args.includes('remove')
        ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: locked', signal: null, truncated: false })
        : nodePlatform.proc.run(cmd, args, { ...opts, env: { ...opts?.env, GIT_CEILING_DIRECTORIES: home } }),
    },
  };
  const repoDir = `${home}/repo`;
  await platform.fs.mkdirp(repoDir);
  await git(platform, repoDir, 'init', '-q');
  await writeFile(`${repoDir}/note.md`, 'awal\n');
  await git(platform, repoDir, 'add', '-A');
  await git(platform, repoDir, 'commit', '-q', '-m', 'awal');
  const repo = await openStore(platform, { dir: `${home}/store` });
  const chats = createConversationService(platform, repo);
  const store = createStore();
  const project = await repo.createProject({ name: 'Proyek', path: repoDir, worktreeCarryChanges: true });
  if (!project) throw new Error('Expected created project');
  store.state.projects.push(project as Project);
  const worktrees = createWorktrees({
    store, getPlatform: () => platform, getChats: () => chats,
    moveQueued: async () => 0, listQueued: () => [],
    getRepo: () => ({
      ...repo,
      updateConversation: (...args: Parameters<typeof repo.updateConversation>) => {
        if (faults.update) throw new Error('gagal simpan');
        return repo.updateConversation(...args);
      },
    }),
  });
  const chat = async () => {
    const conv = createConversation({ cwd: repoDir, projectId: project.id });
    store.state.conversations.push(conv);
    await ensureStoredConversation(store, chats, conv);
    return conv;
  };
  const folderFor = (id: string) => `${home}/.stasiunai/worktrees/${worktreeName(id, repoDir)}`;
  const commit = async (content: string) => {
    await writeFile(`${repoDir}/note.md`, content);
    await git(platform, repoDir, 'commit', '-q', '-am', content.trim());
    return (await git(platform, repoDir, 'rev-parse', 'HEAD')).stdout.trim();
  };
  const originState = async () => [
    (await git(platform, repoDir, 'rev-parse', 'HEAD')).stdout,
    (await git(platform, repoDir, 'status', '--porcelain')).stdout,
    await platform.fs.readText(`${repoDir}/note.md`),
  ].join('|');
  const dirtyRepo = async () => {
    await writeFile(`${repoDir}/note.md`, 'ubah-lokal\n');
    await writeFile(`${repoDir}/baru.txt`, 'baru\n');
  };
  return { platform, repoDir, repo, project: project as Project, faults, worktrees, chat, folderFor, commit, originState, dirtyRepo };
}

for (const method of ['prepare', 'startInNewWorktree', 'moveToWorktree'] as const) {
  test(`${method} creates the worktree from the latest commit after an earlier inspect`, () => withStoreDir(async dir => {
    const env = await createEnv(dir);
    const conv = await env.chat();
    await env.worktrees.inspect(conv);
    const head = await env.commit('versi-dua\n');
    const before = await env.originState();
    if (method === 'prepare') env.worktrees.choose(conv, 'worktree');
    await env.worktrees[method](conv);
    expect(conv.worktree?.base).toBe(head);
    expect(conv.gitBase?.head).toBe(head);
    expect(conv.gitBase?.label).toContain('versi-dua');
    expect(await env.platform.fs.readText(`${conv.worktree?.path}/note.md`)).toBe('versi-dua\n');
    expect(await env.originState()).toBe(before);
  }));
}

test('a failure after files were copied removes the folder so a second attempt succeeds', () => withStoreDir(async dir => {
  const env = await createEnv(dir);
  await env.dirtyRepo();
  const before = await env.originState();
  const conv = await env.chat();
  env.faults.update = true;
  await expect(env.worktrees.startInNewWorktree(conv)).rejects.toThrow('gagal simpan');
  expect(await env.platform.fs.exists(env.folderFor(conv.id))).toBe(false);
  expect(conv.worktree ?? null).toBeNull();
  env.faults.update = false;
  await env.worktrees.startInNewWorktree(conv);
  expect(await env.platform.fs.readText(`${conv.worktree?.path}/note.md`)).toBe('ubah-lokal\n');
  expect(await env.originState()).toBe(before);
}));

test('a failed rollback keeps the original error and shows the leftover folder', () => withStoreDir(async dir => {
  const env = await createEnv(dir);
  await env.dirtyRepo();
  const before = await env.originState();
  const conv = await env.chat();
  env.faults.update = true;
  env.faults.remove = true;
  const error = await env.worktrees.startInNewWorktree(conv).then(() => null, (e: Error) => e);
  expect(error?.message).toContain('gagal simpan');
  expect(error?.message).toContain(env.folderFor(conv.id));
  expect(await env.originState()).toBe(before);
}));

test('a folder that already existed is never removed', () => withStoreDir(async dir => {
  const env = await createEnv(dir);
  const before = await env.originState();
  const conv = await env.chat();
  const folder = env.folderFor(conv.id);
  await mkdir(folder, { recursive: true });
  await writeFile(`${folder}/milik-lama.txt`, 'simpan\n');
  await expect(env.worktrees.startInNewWorktree(conv)).rejects.toThrow('sudah ada');
  expect(await env.platform.fs.readText(`${folder}/milik-lama.txt`)).toBe('simpan\n');
  expect(await env.originState()).toBe(before);
}));

for (const secondRepo of [false, true]) {
  test(`worktree detects Git folders with a plain primary folder (second repo: ${secondRepo})`, () => withStoreDir(async dir => {
    const { platform, repoDir, repo, project, chat, worktrees } = await createEnv(dir);
    const docs = `${await realpath(dir)}/docs`;
    await mkdir(docs);
    const docsId = await repo.addProjectFolder(project.id, docs);
    const paths = [repoDir];
    if (secondRepo) {
      const api = `${await realpath(dir)}/api`;
      await mkdir(api);
      await git(platform, api, 'init', '-q');
      await git(platform, api, 'commit', '--allow-empty', '-qm', 'api');
      await repo.addProjectFolder(project.id, api);
      paths.push(api);
    }
    project.folders = (await repo.listProjectFolders(project.id)).map(folder => ({ ...folder, primary: folder.id === docsId }));
    const conv = await chat();
    conv.cwd = docs;
    conv.selectedFolderIds = project.folders.map(folder => folder.id);
    conv.additionalDirs = paths;
    expect((await worktrees.inspect(conv))?.root).toBe(repoDir);
    expect(conv.worktreeGitPaths).toEqual(paths);
    worktrees.choose(conv, 'worktree');
    await worktrees.prepare(conv);
    const stored = await repo.getEffectiveChatLocations(conv.id);
    expect(stored.map(loc => loc.originPath)).toEqual(paths);
    expect(stored.map(loc => loc.workingPath)).toEqual([conv.cwd, ...conv.additionalDirs]);
    expect(stored.every(loc => loc.mode === 'worktree' && loc.workingPath !== loc.originPath)).toBe(true);
  }));
}
