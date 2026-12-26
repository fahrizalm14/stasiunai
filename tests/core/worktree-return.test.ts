import { expect, test } from 'bun:test';
import { realpath, unlink, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { createWorktree, inspectRepo } from '../../src/core/worktree.js';
import {
  createBranch, createPullRequest, currentBranch, handoffToProject, suggestBranchName,
} from '../../src/core/worktree-return.js';
import { inTemp } from '../temp.js';
import type { ExecResult, Platform, RunOptions } from '../../src/platform/contract.js';
import { mockExecResult, must } from '../platform/mock.js';

interface RecordedCall {
  cmd: string;
  args: string[];
  opts?: RunOptions;
}

const git = (platform: Platform, cwd: string, ...args: string[]) =>
  platform.proc.run('/usr/bin/git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });

function sandboxPlatform(home: string, onRun?: { gh?: (call: RecordedCall) => Promise<ExecResult> }) {
  const base = createNodePlatform();
  const proc = {
    ...base.proc,
    run(cmd: string, args: string[], opts?: RunOptions) {
      if (cmd === '/usr/bin/env' && args[0] === 'gh' && onRun?.gh) return onRun.gh({ cmd, args, opts });
      return base.proc.run(cmd, args, opts);
    },
  };
  return { ...base, proc, fs: { ...base.fs, home: async () => home } };
}

async function initRepo(platform: Platform, repo: string, files: Record<string, string> = { 'note.md': 'awal\n', 'other.md': 'lain\n' }) {
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await platform.proc.run('/usr/bin/git', ['-C', repo, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: repo });
  for (const [name, content] of Object.entries(files)) await writeFile(`${repo}/${name}`, content);
  await git(platform, repo, 'add', '-A');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');
  return inspectRepo(platform, repo);
}

test('suggestBranchName produces a safe branch slug with fallback', () => {
  expect(suggestBranchName(' Perbaikan Login & Profil! ')).toBe('worktree/perbaikan-login-profil');
  expect(suggestBranchName('', 'Chat 12')).toBe('worktree/chat-12');
  expect(suggestBranchName('***', '')).toBe('worktree/chat');
  expect(suggestBranchName('x'.repeat(80)).length).toBeLessThanOrEqual(49);
});

test('handoffToProject applies commits, uncommitted edits and untracked files without ignored files', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo, { 'note.md': 'awal\n', '.gitignore': 'rahasia.txt\n' }), 'repo info');
  await writeFile(`${repo}/rahasia.txt`, 'jangan dibawa\n');
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-a' });

  await writeFile(`${worktree.path}/note.md`, 'ubah-commit\n');
  await git(platform, worktree.path, 'commit', '-q', '-am', 'ubah');
  await writeFile(`${worktree.path}/note.md`, 'ubah-lokal\n');
  await writeFile(`${worktree.path}/baru.txt`, 'file baru\n');
  await writeFile(`${worktree.path}/rahasia.txt`, 'rahasia worktree\n');

  const result = await handoffToProject(platform, worktree);
  expect(result).toEqual({ applied: true, copied: 1 });
  expect(await platform.fs.readText(`${repo}/note.md`)).toBe('ubah-lokal\n');
  expect(await platform.fs.readText(`${repo}/baru.txt`)).toBe('file baru\n');
  expect(await platform.fs.readText(`${repo}/rahasia.txt`)).toBe('jangan dibawa\n');
  expect(await platform.fs.readText(`${worktree.path}/note.md`)).toBe('ubah-lokal\n');
}));

test('handoffToProject detects tracked and untracked conflicts before touching the project folder', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo, { 'note.md': 'awal\n', 'sama.txt': 'awal\n' }), 'repo info');
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-b' });

  await writeFile(`${repo}/note.md`, 'punya-origin\n');
  await writeFile(`${worktree.path}/note.md`, 'punya-worktree\n');
  await writeFile(`${worktree.path}/baru.txt`, 'baru\n');
  await expect(handoffToProject(platform, worktree)).rejects.toThrow('Konflik handoff');
  expect(await platform.fs.readText(`${repo}/note.md`)).toBe('punya-origin\n');
  await expect(platform.fs.readText(`${repo}/baru.txt`)).rejects.toThrow();

  // Modal dobel: perubahan sudah disamakan, tetapi file baru bertabrakan dengan isi berbeda di origin.
  await platform.fs.writeText(`${repo}/note.md`, 'punya-worktree\n');
  await platform.fs.writeText(`${repo}/baru.txt`, 'isi-origin\n');
  await expect(handoffToProject(platform, worktree)).rejects.toThrow('file sudah ada di folder proyek: baru.txt');
  expect(await platform.fs.readText(`${repo}/baru.txt`)).toBe('isi-origin\n');

  // File baru identik tidak menggagalkan handoff; tanpa perubahan lain hasilnya kosong.
  await git(platform, worktree.path, 'checkout', '-q', '--', 'note.md');
  await platform.fs.writeText(`${repo}/note.md`, 'awal\n');
  await platform.fs.writeText(`${repo}/baru.txt`, 'baru\n');
  expect(await handoffToProject(platform, worktree)).toEqual({ applied: false, copied: 0 });

  // Setelah semua perbedaan hilang, worktree kosong ditolak.
  await unlink(`${worktree.path}/baru.txt`);
  await expect(handoffToProject(platform, worktree)).rejects.toThrow('Tidak ada perubahan worktree');
}));

test('handoffToProject rejects incomplete worktree metadata and empty worktrees', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo), 'repo info');
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-c' });
  await expect(handoffToProject(platform, { worktree: worktree.path } as unknown as Parameters<typeof handoffToProject>[1]))
    .rejects.toThrow('Informasi worktree belum lengkap');
  await expect(handoffToProject(platform, worktree)).rejects.toThrow('Tidak ada perubahan worktree');
  await expect(handoffToProject(platform, { ...worktree, repo: worktree.path, path: worktree.path }))
    .rejects.toThrow('Folder worktree sama dengan folder proyek');
}));

test('createBranch turns detached HEAD into a new branch and refuses invalid or duplicate names', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo), 'repo info');
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-d' });
  expect(await currentBranch(platform, worktree.path)).toBeNull();

  expect((await createBranch(platform, worktree.path, 'worktree/fitur')).branch).toBe('worktree/fitur');
  expect(await currentBranch(platform, worktree.path)).toBe('worktree/fitur');
  await expect(createBranch(platform, worktree.path, 'worktree/fitur')).rejects.toThrow('Branch sudah ada');
  await expect(createBranch(platform, worktree.path, 'bad name')).rejects.toThrow('Nama branch tidak valid');
  await expect(createBranch(platform, worktree.path, '')).rejects.toThrow('Nama branch tidak boleh kosong');
  await expect(createBranch(platform, worktree.path, '--help')).rejects.toThrow('Nama branch tidak valid');
}));

test('createPullRequest pushes the branch and invokes gh with validated arguments', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const calls: RecordedCall[] = [];
  const platform = sandboxPlatform(root, {
    async gh(call) {
      calls.push(call);
      return mockExecResult({ stdout: 'https://github.com/example/repo/pull/7\n' });
    },
  });
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo), 'repo info');
  const bare = `${root}/remote.git`;
  await git(platform, root, 'init', '--bare', '-q', bare);
  await git(platform, repo, 'remote', 'add', 'origin', bare);
  await git(platform, repo, 'push', '-q', '-u', 'origin', 'main');

  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-e' });
  await expect(createPullRequest(platform, { cwd: worktree.path, title: 'Fitur', repo }))
    .rejects.toThrow('Buat branch terlebih dahulu');
  await createBranch(platform, worktree.path, 'worktree/uji');
  await writeFile(`${worktree.path}/note.md`, 'baru\n');
  await expect(createPullRequest(platform, { cwd: worktree.path, title: 'Fitur', repo }))
    .rejects.toThrow('Commit atau batalkan perubahan lokal');

  await git(platform, worktree.path, 'commit', '-q', '-am', 'ubah');
  const result = await createPullRequest(platform, {
    cwd: worktree.path, title: 'Fitur baru', body: 'Isi PR\nbaris dua', repo,
  });
  expect(result).toEqual({ url: 'https://github.com/example/repo/pull/7', branch: 'worktree/uji', base: 'main' });
  expect(calls).toHaveLength(1);
  expect(calls[0].args).toEqual([
    'gh', 'pr', 'create', '--base=main', '--head=worktree/uji', '--title=Fitur baru', '--body=Isi PR\nbaris dua',
  ]);
  expect(calls[0].opts?.cwd).toBe(worktree.path);
  const pushed = await git(platform, bare, 'rev-parse', '--verify', 'refs/heads/worktree/uji');
  expect(pushed.code).toBe(0);

  await expect(createPullRequest(platform, { cwd: worktree.path, title: '', repo })).rejects.toThrow('Judul PR tidak boleh kosong');

  // An optional empty description must still reach gh as --body, or gh refuses the non-interactive call.
  calls.length = 0;
  await createPullRequest(platform, { cwd: worktree.path, title: 'Tanpa deskripsi', repo });
  expect(calls).toHaveLength(1);
  expect(calls[0].args).toContain('--body=');
  expect(calls[0].args).toContain('--title=Tanpa deskripsi');
}));

test('createPullRequest reports missing remote and gh failures without leaking remote credentials', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root, {
    async gh() {
      return {
        stdout: '', stderr: 'fatal: not logged in https://ghp_secretsecretsecretsecret@github.com/x', code: 1, signal: null, truncated: false,
      };
    },
  });
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo), 'repo info');
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-f' });
  await createBranch(platform, worktree.path, 'worktree/uji');

  await expect(createPullRequest(platform, { cwd: worktree.path, title: 'Fitur', repo }))
    .rejects.toThrow('Remote origin belum diatur');

  const bare = `${root}/remote.git`;
  await git(platform, root, 'init', '--bare', '-q', bare);
  await git(platform, repo, 'remote', 'add', 'origin', bare);
  let message = '';
  try {
    await createPullRequest(platform, { cwd: worktree.path, title: 'Fitur', repo });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain('not logged in');
  expect(message).toContain('//***@github.com');
  expect(message).not.toContain('ghp_secret');
}));
