import { expect, test } from 'bun:test';
import { realpath, rm, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import type { Platform } from '../../src/platform/contract.js';
import { inTemp } from '../temp.js';
import {
  checkWorktreeGroup,
  cleanupWorktreeGroup,
  createWorktreeGroup,
  handoffWorktreeGroup,
  inspectGroupHandoff,
  recoverWorktreeGroupMember,
  validateWorktreeGroupPreflight,
  worktreeGroupMemberPath,
  type WorktreeGroupProgress,
} from '../../src/core/worktree-group.js';
import { buildWorktreeContext } from '../../src/core/worktree-context.js';
import { openStore } from '../../src/core/store/repo.js';
import { worktreeExists } from '../../src/core/worktree.js';

const git = (platform: Platform, cwd: string, ...args: string[]) =>
  platform.proc.run('/usr/bin/git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });

function sandboxPlatform(home: string): Platform {
  const base = createNodePlatform();
  return { ...base, fs: { ...base.fs, home: async () => home } };
}

async function initRepo(platform: Platform, dir: string, files: Record<string, string> = { 'README.md': 'init\n' }) {
  await platform.fs.mkdirp(dir);
  await git(platform, dir, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(files)) {
    await writeFile(`${dir}/${name}`, content);
  }
  await git(platform, dir, 'add', '.');
  await git(platform, dir, 'commit', '-q', '-m', 'awal');
}

test('preflight rejects unborn repo and resolves differing base branches without git checkout in origin', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const unborn = `${root}/empty-repo`;
  await platform.fs.mkdirp(unborn);
  await git(platform, unborn, 'init', '-q', '-b', 'main');

  const repoA = `${root}/repo-a`;
  await initRepo(platform, repoA, { 'a.txt': 'main-a\n' });
  await git(platform, repoA, 'branch', 'dev');
  await git(platform, repoA, 'checkout', '-q', 'dev');
  await writeFile(`${repoA}/a.txt`, 'dev-a\n');
  await git(platform, repoA, 'commit', '-q', '-am', 'dev commit');
  const devSha = (await git(platform, repoA, 'rev-parse', 'HEAD')).stdout.trim();
  await git(platform, repoA, 'checkout', '-q', 'main');
  const mainSha = (await git(platform, repoA, 'rev-parse', 'HEAD')).stdout.trim();

  // Unborn repo fails pre-flight with clear Indonesian explanation
  const bad = await validateWorktreeGroupPreflight(platform, [
    { folderId: 'f1', name: 'Repo A', path: repoA },
    { folderId: 'f2', name: 'Repo Kosong', path: unborn },
  ]);
  expect(bad.ok).toBe(false);
  if (!bad.ok) {
    expect(bad.errors).toHaveLength(1);
    expect(bad.errors[0]!.reason).toContain('belum memiliki commit');
  }

  // Differing base branch resolves devSha without running git checkout in origin
  const ok = await validateWorktreeGroupPreflight(platform, [
    { folderId: 'f1', name: 'Repo A', path: repoA, baseBranch: 'dev' },
  ]);
  expect(ok.ok).toBe(true);
  if (ok.ok) {
    expect(ok.repos[0]!.baseHead).toBe(devSha);
    expect(ok.repos[0]!.baseHead).not.toBe(mainSha);
    // Origin is still on main!
    const currentOriginBranch = (await git(platform, repoA, 'symbolic-ref', '--short', 'HEAD')).stdout.trim();
    expect(currentOriginBranch).toBe('main');
  }
}));

test('worktree group uses collision-free ID layout, per-repo include/carry/setup, and renders context mapping', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  // Identical basenames in different parent directories
  const apiA = `${root}/svc-a/api`;
  const apiB = `${root}/svc-b/api`;
  await initRepo(platform, apiA, { 'index.ts': 'a\n', '.gitignore': '.env.local\n' });
  await initRepo(platform, apiB, { 'index.ts': 'b\n' });

  // Repo A has .worktreeinclude + ignored file + uncommitted tracked edit
  await writeFile(`${apiA}/.worktreeinclude`, '.env.local\n');
  await writeFile(`${apiA}/.env.local`, 'SECRET_A=1\n');
  await writeFile(`${apiA}/index.ts`, 'a-dirty\n');

  const preflight = await validateWorktreeGroupPreflight(platform, [
    { folderId: 'fld_a', name: 'API A', path: apiA, setupCommand: 'touch setup-ran.txt', carryChanges: true },
    { folderId: 'fld_b', name: 'API B', path: apiB, setupCommand: null, carryChanges: false },
  ]);
  expect(preflight.ok).toBe(true);
  if (!preflight.ok) return;

  const events: WorktreeGroupProgress[] = [];
  const created = await createWorktreeGroup(platform, {
    projectId: 'proj_1',
    conversationId: 'chat_1',
    repos: preflight.repos,
    onProgress: ev => events.push(ev),
  });
  expect(created.ok).toBe(true);
  if (!created.ok) return;

  expect(created.members).toHaveLength(2);
  const [mA, mB] = created.members;
  expect(mA!.worktreePath).toBe(worktreeGroupMemberPath(root, 'proj_1', 'chat_1', 'fld_a'));
  expect(mB!.worktreePath).toBe(worktreeGroupMemberPath(root, 'proj_1', 'chat_1', 'fld_b'));
  expect(mA!.worktreePath).not.toBe(mB!.worktreePath);

  // Repo A got .worktreeinclude, carried changes, and setup output
  expect(await platform.fs.readText(`${mA!.worktreePath}/.env.local`)).toBe('SECRET_A=1\n');
  expect(await platform.fs.readText(`${mA!.worktreePath}/index.ts`)).toBe('a-dirty\n');
  expect(await platform.fs.exists(`${mA!.worktreePath}/setup-ran.txt`)).toBe(true);

  // Repo B did NOT run Repo A's setup command
  expect(await platform.fs.exists(`${mB!.worktreePath}/setup-ran.txt`)).toBe(false);
  expect(await platform.fs.readText(`${mB!.worktreePath}/index.ts`)).toBe('b\n');

  // Both are detached HEAD
  const branchA = await git(platform, mA!.worktreePath, 'symbolic-ref', '--quiet', '--short', 'HEAD');
  expect(branchA.code).not.toBe(0);

  // Progress events fired per repo
  expect(events.some(e => e.folderId === 'fld_a' && e.phase === 'setup')).toBe(true);
  expect(events.some(e => e.folderId === 'fld_b' && e.phase === 'done')).toBe(true);

  // Context prompt maps folder name -> actual worktree path
  const ctx = buildWorktreeContext({
    worktree: { path: mA!.worktreePath, repo: mA!.originPath, base: mA!.baseHead },
    members: created.members.map(m => ({ name: m.name, path: m.worktreePath, repo: m.originPath, base: m.baseHead, sourceBranch: m.sourceBranch })),
  });
  expect(ctx).toContain('Konteks kelompok worktree');
  expect(ctx).toContain(`API A: ${mA!.worktreePath}`);
  expect(ctx).toContain(`API B: ${mB!.worktreePath}`);
}));

test('partial failure cleans only clean newly created worktree, preserves setup output, and retries cleanly', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repoClean = `${root}/clean-repo`;
  const repoSetup = `${root}/setup-repo`;
  const repoFail = `${root}/fail-repo`;
  await initRepo(platform, repoClean);
  await initRepo(platform, repoSetup);
  await initRepo(platform, repoFail);

  const preflight = await validateWorktreeGroupPreflight(platform, [
    { folderId: 'f_clean', name: 'Clean', path: repoClean },
    { folderId: 'f_setup', name: 'Setup', path: repoSetup, setupCommand: 'touch out.txt' },
    { folderId: 'f_fail', name: 'Fail', path: repoFail, setupCommand: 'false' },
  ]);
  expect(preflight.ok).toBe(true);
  if (!preflight.ok) return;

  const attempt1 = await createWorktreeGroup(platform, {
    projectId: 'proj_rb',
    conversationId: 'chat_rb',
    repos: preflight.repos,
  });
  expect(attempt1.ok).toBe(false);
  if (attempt1.ok) return;

  expect(attempt1.failure.failedFolderId).toBe('f_fail');
  const cleanOut = attempt1.failure.members.find(m => m.folderId === 'f_clean');
  const setupOut = attempt1.failure.members.find(m => m.folderId === 'f_setup');
  expect(cleanOut?.status).toBe('clean-removed');
  expect(setupOut?.status).toBe('preserved');

  // Clean worktree was removed; setup-output worktree was preserved!
  expect(await platform.fs.exists(cleanOut!.worktreePath)).toBe(false);
  expect(await platform.fs.exists(`${setupOut!.worktreePath}/out.txt`)).toBe(true);

  // Retry after fixing repoFail setup command reuses preserved worktree and succeeds
  const fixedRepos = preflight.repos.map(r => (r.folderId === 'f_fail' ? { ...r, setupCommand: null } : r));
  const attempt2 = await createWorktreeGroup(platform, {
    projectId: 'proj_rb',
    conversationId: 'chat_rb',
    repos: fixedRepos,
  });
  expect(attempt2.ok).toBe(true);
  if (!attempt2.ok) return;
  expect(attempt2.members).toHaveLength(3);
  expect(await platform.fs.exists(`${setupOut!.worktreePath}/out.txt`)).toBe(true);
}));

test('single-member recovery, archive cleanup snapshot verification, active protection, and SQLite persistence', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo1 = `${root}/r1`;
  const repo2 = `${root}/r2`;
  await initRepo(platform, repo1, { 'one.txt': 'v1\n' });
  await initRepo(platform, repo2, { 'two.txt': 'v2\n' });

  const preflight = await validateWorktreeGroupPreflight(platform, [
    { folderId: 'f1', name: 'Repo Satu', path: repo1 },
    { folderId: 'f2', name: 'Repo Dua', path: repo2 },
  ]);
  expect(preflight.ok).toBe(true);
  if (!preflight.ok) return;

  const created = await createWorktreeGroup(platform, {
    projectId: 'proj_s',
    conversationId: 'chat_s',
    repos: preflight.repos,
  });
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const [m1, m2] = created.members;

  // Persist group in SQLite store and verify getEffectiveChatLocations
  const store = await openStore(platform, { dir: `${root}/.stasiunai` });
  const proj = await store.createProject({ name: 'Multi', path: repo1, additionalFolders: [repo2] });
  expect(proj).toBeTruthy();
  const conv = await store.createConversation({ projectId: proj!.id, title: 'Multi chat', folderPath: repo1 });
  expect(conv).toBeTruthy();
  const folders = await store.listProjectFolders(proj!.id);
  const mappedMembers = created.members.map((m, i) => ({ ...m, folderId: folders[i]!.id }));
  await store.saveChatWorktreeGroup(conv!.id, mappedMembers);
  const locs = await store.getEffectiveChatLocations(conv!.id);
  expect(locs).toHaveLength(2);
  expect(locs.every(l => l.mode === 'worktree')).toBe(true);
  expect(locs[0]!.worktreePath).toBe(m1!.worktreePath);
  expect(locs[1]!.worktreePath).toBe(m2!.worktreePath);

  // Edit member 1 (uncommitted), delete member 2 from disk, recover ONLY member 2
  await writeFile(`${m1!.worktreePath}/one.txt`, 'unsaved-edit\n');
  await rm(m2!.worktreePath, { recursive: true, force: true });
  const health = await checkWorktreeGroup(platform, created.members);
  expect(health[0]!.exists).toBe(true);
  expect(health[1]!.exists).toBe(false);

  await recoverWorktreeGroupMember(platform, m2!);
  expect(await worktreeExists(platform, { path: m2!.worktreePath, base: m2!.baseHead, repo: m2!.repoRoot })).toBe(true);
  // Member 1's uncommitted edit was NOT overwritten
  expect(await platform.fs.readText(`${m1!.worktreePath}/one.txt`)).toBe('unsaved-edit\n');

  // Active chat protection: cleanup never removes any member while active
  const activeRes = await cleanupWorktreeGroup(platform, {
    members: created.members,
    isActive: () => true,
  });
  expect(activeRes.every(r => !r.removed && r.retainedReason === 'active')).toBe(true);

  // Snapshot failure retains dirty member 1 while clean member 2 can still be removed
  const failSnapRes = await cleanupWorktreeGroup(platform, {
    members: created.members,
    isActive: () => false,
    snapshotMember: async () => { throw new Error('disk full'); },
  });
  expect(failSnapRes[0]!.removed).toBe(false);
  expect(failSnapRes[0]!.retainedReason).toBe('snapshot-failed');
  expect(await platform.fs.exists(m1!.worktreePath)).toBe(true);
  expect(failSnapRes[1]!.removed).toBe(true);

  // Clearing group in SQLite restores local mode
  await store.clearChatWorktreeGroup(conv!.id);
  const afterClear = await store.getEffectiveChatLocations(conv!.id);
  expect(afterClear.every(l => l.mode === 'local' && l.worktreePath === null)).toBe(true);
}));

test('multi-repo handoff detects conflicts without mutating origin and applies only selected clean repos', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repoA = `${root}/ha`;
  const repoB = `${root}/hb`;
  await initRepo(platform, repoA, { 'file.txt': 'line1\n' });
  await initRepo(platform, repoB, { 'file.txt': 'line1\n' });

  const preflight = await validateWorktreeGroupPreflight(platform, [
    { folderId: 'fa', name: 'Repo A', path: repoA },
    { folderId: 'fb', name: 'Repo B', path: repoB },
  ]);
  expect(preflight.ok).toBe(true);
  if (!preflight.ok) return;

  const created = await createWorktreeGroup(platform, {
    projectId: 'proj_h',
    conversationId: 'chat_h',
    repos: preflight.repos,
  });
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const [mA, mB] = created.members;

  // Repo A: clean edit in worktree, origin untouched
  await writeFile(`${mA!.worktreePath}/file.txt`, 'line1-from-worktree\n');
  // Repo B: conflicting edit in BOTH worktree and origin
  await writeFile(`${mB!.worktreePath}/file.txt`, 'worktree-change\n');
  await writeFile(`${repoB}/file.txt`, 'user-origin-change\n');

  const candidates = await inspectGroupHandoff(platform, created.members);
  expect(candidates[0]!.hasChanges).toBe(true);
  expect(candidates[0]!.conflict).toBeNull();
  expect(candidates[1]!.hasChanges).toBe(true);
  expect(candidates[1]!.conflict).not.toBeNull();
  // Origin B was NOT mutated by inspection
  expect(await platform.fs.readText(`${repoB}/file.txt`)).toBe('user-origin-change\n');

  // Handoff selected repos (A succeeds, B refuses and never overwrites user changes)
  const results = await handoffWorktreeGroup(platform, created.members, ['fa', 'fb']);
  expect(results[0]!.ok).toBe(true);
  expect(results[1]!.ok).toBe(false);
  expect(await platform.fs.readText(`${repoA}/file.txt`)).toBe('line1-from-worktree\n');
  expect(await platform.fs.readText(`${repoB}/file.txt`)).toBe('user-origin-change\n');
}));
