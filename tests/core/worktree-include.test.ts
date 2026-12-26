import { expect, test } from 'bun:test';
import { realpath, symlink, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { inspectRepo, createWorktree } from '../../src/core/worktree.js';
import { carryUncommitted, copyWorktreeIncludes, matchesInclude, parseIncludePatterns } from '../../src/core/worktree-include.js';
import { parseCommandLine, runSetupCommand } from '../../src/core/worktree-setup.js';
import { inTemp } from '../temp.js';
import type { Platform } from '../../src/platform/contract.js';
import { must } from '../platform/mock.js';

const git = (platform: Platform, cwd: string, ...args: string[]) =>
  platform.proc.run('/usr/bin/git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });

function sandboxPlatform(home: string, onRead?: (path: string) => void) {
  const base = createNodePlatform();
  const readText = async (path: string) => {
    onRead?.(path);
    return base.fs.readText(path);
  };
  return { ...base, fs: { ...base.fs, home: async () => home, readText } };
}

async function initRepo(platform: Platform, repo: string, files: Record<string, string>) {
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  for (const [name, content] of Object.entries(files)) {
    const full = `${repo}/${name}`;
    await platform.fs.mkdirp(full.slice(0, full.lastIndexOf('/')));
    await writeFile(full, content);
  }
  await git(platform, repo, 'add', '-A');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');
  return inspectRepo(platform, repo);
}

test('worktreeinclude patterns follow gitignore-style matching with negation and directories', () => {
  const rules = parseIncludePatterns([
    '# komentar', '', '.env', 'secrets/', '/dist/', '*.log', '!keep.log', 'docs/**/*.md', '\\#literal',
  ].join('\n'));
  expect(matchesInclude(rules, '.env')).toBe(true);
  expect(matchesInclude(rules, 'sub/.env')).toBe(true);
  expect(matchesInclude(rules, 'secrets/token')).toBe(true);
  expect(matchesInclude(rules, 'sub/secrets/token')).toBe(true);
  expect(matchesInclude(rules, 'dist/app.js')).toBe(true);
  expect(matchesInclude(rules, 'sub/dist/app.js')).toBe(false);
  expect(matchesInclude(rules, 'debug.log')).toBe(true);
  expect(matchesInclude(rules, 'keep.log')).toBe(false);
  expect(matchesInclude(rules, 'docs/a.md')).toBe(true);
  expect(matchesInclude(rules, 'docs/x/y/a.md')).toBe(true);
  expect(matchesInclude(rules, '#literal')).toBe(true);
  expect(matchesInclude(rules, 'other.txt')).toBe(false);
});

test('worktreeinclude copies only ignored regular files, never overwrites or follows symlinks, and never reads secrets', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const reads: string[] = [];
  const platform = sandboxPlatform(root, path => reads.push(path));
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo, {
    'tracked.txt': 'dari-commit\n',
    '.gitignore': '.env\nsecrets/\ndist/\n*.log\ntmp.log\nkeep.log\nlink.env\n',
    '.worktreeinclude': '.env\nsecrets/\ndist/\n*.log\n!keep.log\n!tmp.log\ntracked.txt\nlink.env\n',
  }), 'repo info');
  const secret = 'RAHASIA-ENV-123';
  await writeFile(`${repo}/.env`, secret);
  await platform.fs.mkdirp(`${repo}/secrets`);
  await writeFile(`${repo}/secrets/token`, `${secret}-TOKEN`);
  await platform.fs.mkdirp(`${repo}/dist`);
  await writeFile(`${repo}/dist/app.js`, 'console.log(1);\n');
  await writeFile(`${repo}/ignored.log`, 'log\n');
  await writeFile(`${repo}/tmp.log`, 'abaikan\n');
  await symlink(`${repo}/.env`, `${repo}/link.env`);

  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-inc' });
  const result = await copyWorktreeIncludes(platform, { repo, worktree: worktree.path });
  expect(result).toEqual({ copied: 4 });
  expect(await platform.fs.readText(`${worktree.path}/.env`)).toBe(secret);
  expect(await platform.fs.readText(`${worktree.path}/secrets/token`)).toBe(`${secret}-TOKEN`);
  expect(await platform.fs.readText(`${worktree.path}/dist/app.js`)).toBe('console.log(1);\n');
  expect(await platform.fs.readText(`${worktree.path}/ignored.log`)).toBe('log\n');
  expect(await platform.fs.exists(`${worktree.path}/tmp.log`)).toBe(false);
  expect(await platform.fs.exists(`${worktree.path}/link.env`)).toBe(false);
  expect(await platform.fs.readText(`${worktree.path}/tracked.txt`)).toBe('dari-commit\n');
  expect(reads.some(path => path.startsWith(repo) && (path.endsWith('/.env') || path.includes('/secrets/')))).toBe(false);
  expect(JSON.stringify(result)).not.toContain(secret);

  // Existing destination files are left alone on a second copy.
  await writeFile(`${worktree.path}/ignored.log`, 'lokal\n');
  expect(await copyWorktreeIncludes(platform, { repo, worktree: worktree.path })).toEqual({ copied: 0 });
  expect(await platform.fs.readText(`${worktree.path}/ignored.log`)).toBe('lokal\n');
}));

test('carryUncommitted recreates local edits, deletion, staged and untracked files without ignored secrets', () => inTemp(async rawRoot => {
  const root = await realpath(rawRoot);
  const platform = sandboxPlatform(root);
  const repo = `${root}/repo`;
  const info = must(await initRepo(platform, repo, {
    'a.txt': 'awal\n', 'b.txt': 'hapus\n', '.gitignore': '.env\n',
  }), 'repo info');
  await writeFile(`${repo}/a.txt`, 'ubah\n');
  await writeFile(`${repo}/staged.txt`, 'baru-staged\n');
  await git(platform, repo, 'add', 'staged.txt');
  await writeFile(`${repo}/untracked.txt`, 'baru\n');
  await writeFile(`${repo}/.env`, 'rahasia\n');
  await platform.proc.run('/bin/rm', [`${repo}/b.txt`], { cwd: repo });
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-carry' });
  const result = await carryUncommitted(platform, { repo, worktree: worktree.path });
  expect(result).toEqual({ applied: true, copied: 1 });
  expect(await platform.fs.readText(`${worktree.path}/a.txt`)).toBe('ubah\n');
  expect(await platform.fs.exists(`${worktree.path}/b.txt`)).toBe(false);
  expect(await platform.fs.readText(`${worktree.path}/staged.txt`)).toBe('baru-staged\n');
  expect(await platform.fs.readText(`${worktree.path}/untracked.txt`)).toBe('baru\n');
  expect(await platform.fs.exists(`${worktree.path}/.env`)).toBe(false);
  expect(await platform.fs.readText(`${repo}/a.txt`)).toBe('ubah\n');
  expect(await platform.fs.exists(`${repo}/b.txt`)).toBe(false);
}));

test('setup commands are tokenized and run without a shell', async () => {
  expect(parseCommandLine('bun install')).toEqual(['bun', 'install']);
  expect(parseCommandLine(`node -e "console.log('a b')" 'x y'`)).toEqual(['node', '-e', "console.log('a b')", 'x y']);
  expect(parseCommandLine('echo a\\ b')).toEqual(['echo', 'a b']);
  expect(() => parseCommandLine('')).toThrow('Perintah setup tidak valid.');
  expect(() => parseCommandLine('echo "belum tutup')).toThrow('Perintah setup tidak valid.');
  expect(() => parseCommandLine('echo a\nb')).toThrow('Perintah setup tidak valid.');
  const platform = createNodePlatform();
  const ok = await runSetupCommand(platform, { cwd: process.cwd(), command: '/bin/echo $HOME halo' });
  expect(ok).toMatchObject({ ok: true, output: '$HOME halo', command: '/bin/echo $HOME halo' });
  const failed = await runSetupCommand(platform, { cwd: process.cwd(), command: '/usr/bin/false' });
  expect(failed.ok).toBe(false);
  expect(failed.code).not.toBe(0);
});
