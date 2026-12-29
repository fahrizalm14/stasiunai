import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { commitMessagePrompt } from '../../src/core/commit-message.js';
import { inTemp } from '../temp.js';
import type { ExecResult, RunOptions } from '../../src/platform/contract.js';
import { mockExecResult, mockPlatform } from '../platform/mock.js';
import {
  commit,
  commitIndex,
  diff,
  discard,
  GIT_TIMEOUT_MS,
  MAX_UNTRACKED_BYTES,
  NO_HEAD_DISCARD,
  parseDiffLines,
  parsePorcelainZ,
  indexEntries,
  runGit,
  status,
  updateIndex,
  validateRelPath,
} from '../../src/core/git.js';

function makeMockPlatform({ runImpl, files = {}, home = '/Users/tester' }: {
  runImpl?: (cmd: string, args: string[], opts?: RunOptions) => Partial<ExecResult> | Promise<Partial<ExecResult>>;
  files?: Record<string, string>;
  home?: string;
} = {}) {
  const calls: Array<{ cmd: string; args: string[]; opts?: RunOptions }> = [];
  const trashed: string[] = [];
  return {
    calls,
    trashed,
    platform: mockPlatform({
      proc: {
        async run(cmd, args, opts) {
          calls.push({ cmd, args, opts });
          if (runImpl) return mockExecResult(await runImpl(cmd, args, opts));
          return mockExecResult({ stdout: args.includes('ls-files') ? `${args.at(-1)}\0` : '' });
        },
      },
      fs: {
        async home() { return home; },
        async readText(path) {
          if (!(path in files)) throw new Error(`ENOENT: ${path}`);
          return files[path];
        },
        async trash(path) {
          trashed.push(path);
        },
      },
    }),
  };
}

describe('core/git parsePorcelainZ', () => {
  test('parses modified, added, deleted, untracked, renamed, and spaced paths', () => {
    const raw = [
      ' M src/app.js',
      'A  src/new file.js',
      ' D old.txt',
      '?? notes/my draft.md',
      'R  src/renamed file.js',
      'src/old name.js',
      '',
    ].join('\0');

    const entries = parsePorcelainZ(raw);
    expect(entries).toEqual([
      { path: 'src/app.js', x: ' ', y: 'M', kind: 'modified' },
      { path: 'src/new file.js', x: 'A', y: ' ', kind: 'added' },
      { path: 'old.txt', x: ' ', y: 'D', kind: 'deleted' },
      { path: 'notes/my draft.md', x: '?', y: '?', kind: 'untracked' },
      { path: 'src/renamed file.js', x: 'R', y: ' ', kind: 'renamed', origPath: 'src/old name.js' },
    ]);
  });
});

describe('core/git validateRelPath', () => {
  test('accepts safe relative paths including spaces', () => {
    expect(validateRelPath('src/ui/right-panel.js')).toBe('src/ui/right-panel.js');
    expect(validateRelPath('docs/catatan baru.md')).toBe('docs/catatan baru.md');
  });

  test('rejects traversal, absolute paths, leading dash, NUL, and line breaks', () => {
    expect(() => validateRelPath('../x')).toThrow();
    expect(() => validateRelPath('a/../b')).toThrow();
    expect(() => validateRelPath('/etc/passwd')).toThrow();
    expect(() => validateRelPath('-rf')).toThrow();
    expect(() => validateRelPath('--force')).toThrow();
    expect(() => validateRelPath('~/secret')).toThrow();
    expect(() => validateRelPath('file\0name')).toThrow();
    expect(() => validateRelPath('file\nname')).toThrow();
    expect(() => validateRelPath('file\rname')).toThrow();
    expect(() => validateRelPath('')).toThrow();
  });
});

describe('core/git operations', () => {
  test('status passes exact args and handles non-git repo', async () => {
    const { platform, calls } = makeMockPlatform({
      runImpl: () => ({ stdout: '', stderr: 'fatal: not a git repository', code: 128, signal: null, truncated: false }),
    });
    const res = await status(platform, '/tmp/proj');
    expect(res).toEqual({ repo: false, files: [], hasHead: false });
    expect(calls).toEqual([{
      cmd: '/usr/bin/git',
      args: ['--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
        '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
      opts: { cwd: '/tmp/proj', timeout: GIT_TIMEOUT_MS },
    }]);
  });

  test('runGit applies a default timeout and preserves explicit overrides', async () => {
    const { platform, calls } = makeMockPlatform();
    await runGit(platform, '/tmp/proj', ['status']);
    await runGit(platform, '/tmp/proj', ['push'], undefined, 4321);
    expect(calls[0].opts?.timeout).toBe(GIT_TIMEOUT_MS);
    expect(calls[1].opts?.timeout).toBe(4321);
  });

  test('diff handles tracked files via git diff HEAD -- <path> and untracked via fs.readText', async () => {
    const { platform, calls } = makeMockPlatform({
      files: { '/tmp/proj/baru.txt': 'baris 1\nbaris 2\n' },
      runImpl: () => ({
        stdout: '@@ -1,1 +1,2 @@\n-lama\n+baru\n+tambah\n',
        stderr: '',
        code: 0,
        signal: null,
        truncated: false,
      }),
    });

    const tracked = await diff(platform, '/tmp/proj', 'src/a.js');
    expect(calls[1].args.slice(5)).toEqual(['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', 'src/a.js']);
    expect(tracked.lines.filter((l) => l.type === 'add').length).toBe(2);
    expect(tracked.lines.filter((l) => l.type === 'del').length).toBe(1);

    const untracked = await diff(platform, '/tmp/proj', 'baru.txt', { untracked: true });
    expect(untracked.untracked).toBe(true);
    expect(untracked.lines).toEqual([
      { type: 'add', oldLine: null, newLine: 1, text: 'baris 1' },
      { type: 'add', oldLine: null, newLine: 2, text: 'baris 2' },
    ]);
  });

  test('discard restores tracked files and moves untracked files to Trash', async () => {
    const { platform, calls, trashed } = makeMockPlatform();

    await discard(platform, '/tmp/proj', 'src/a.js', { untracked: false });
    expect(calls[1].args.slice(5)).toEqual(['restore', '--source=HEAD', '--staged', '--worktree', '--', 'src/a.js']);
    expect(calls[1].opts?.cwd).toBe('/tmp/proj');

    await discard(platform, '/tmp/proj', 'baru.txt', { untracked: true });
    expect(trashed).toEqual(['/tmp/proj/baru.txt']);
  });

  test('commit runs git add and git commit locally and never calls push', async () => {
    const { platform, calls } = makeMockPlatform();

    const message = '--amend\nPerbarui panel';
    await commit(platform, '/tmp/proj', message, ['src/a.js', ':(glob)*']);
    expect(calls.length).toBe(2);
    expect(calls[0].args.slice(5)).toEqual(['add', '--', 'src/a.js', ':(glob)*']);
    expect(calls[1].args.slice(5)).toEqual(['commit', '--no-gpg-sign', '-m', message, '--', 'src/a.js', ':(glob)*']);
    for (const call of calls) {
      expect(call.cmd).toBe('/usr/bin/git');
      expect(call.args[0]).toBe('--literal-pathspecs');
      expect(call.args).not.toContain('push');
      expect(call.args).not.toContain('remote');
      expect(call.args).not.toContain('fetch');
      expect(call.args).not.toContain('config');
    }
  });

  test('parseDiffLines tracks line numbers accurately', () => {
    const lines = parseDiffLines('@@ -10,2 +20,2 @@\n konteks\n-hapus\n+tambah\n');
    expect(lines).toEqual([
      { type: 'hunk', oldLine: null, newLine: null, text: '@@ -10,2 +20,2 @@' },
      { type: 'context', oldLine: 10, newLine: 20, text: 'konteks' },
      { type: 'del', oldLine: 11, newLine: null, text: 'hapus' },
      { type: 'add', oldLine: null, newLine: 21, text: 'tambah' },
    ]);
  });
});


test('uses working tree content in an unborn Git repository, protects staged files, and clips large additions', () => inTemp(async root => {
  const platform = createNodePlatform();
  const trashed: string[] = [];
  platform.fs.trash = async path => { trashed.push(path); };
  expect((await platform.proc.run('/usr/bin/git', ['init', '-q'], { cwd: root })).code).toBe(0);
  await mkdir(`${root}/src`);
  await writeFile(`${root}/sibling.txt`, 'outside selected subfolder');
  const cwd = `${root}/src`;
  await writeFile(`${cwd}/first.txt`, 'staged');
  expect((await platform.proc.run('/usr/bin/git', ['add', '--', 'first.txt'], { cwd })).code).toBe(0);
  await writeFile(`${cwd}/first.txt`, '++extra\n--literal\n');

  const state = await status(platform, cwd);
  expect(state.repo).toBe(true);
  expect(state.hasHead).toBe(false);
  expect(state.files.map(file => [file.path, file.x])).toEqual([['first.txt', 'A']]);
  const result = await diff(platform, cwd, 'first.txt');
  expect(result.lines.map(line => [line.type, line.text])).toEqual([['add', '++extra'], ['add', '--literal']]);
  await expect(discard(platform, cwd, 'first.txt')).rejects.toThrow(NO_HEAD_DISCARD);
  await expect(discard(platform, cwd, 'first.txt', { untracked: true })).rejects.toThrow('sudah berubah status');
  expect(trashed).toEqual([]);

  await writeFile(`${cwd}/large.txt`, 'a'.repeat(MAX_UNTRACKED_BYTES + 10));
  const large = await diff(platform, cwd, 'large.txt', { untracked: true });
  expect(large.truncated).toBe(true);
  expect(large.lines[0].text.length).toBe(MAX_UNTRACKED_BYTES);
  await discard(platform, cwd, 'large.txt', { untracked: true });
  expect(trashed).toEqual([`${cwd}/large.txt`]);
}));

test('the index commits version A and leaves version B, and unstaging renames or additions preserves disk edits', () => inTemp(async root => {
  const platform = createNodePlatform();
  const git = async (...args: string[]) => {
    const res = await runGit(platform, root, args);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout);
    return res.stdout;
  };
  const file = async (group: 'staged' | 'unstaged', path: string) => indexEntries((await status(platform, root)).files, group)
    .find(entry => entry.path === path)!;
  await git('init', '-q');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await writeFile(`${root}/new.txt`, 'A\n');
  await updateIndex(platform, root, [await file('unstaged', 'new.txt')], 'stage');
  await updateIndex(platform, root, [await file('staged', 'new.txt')], 'unstage');
  expect(await readFile(`${root}/new.txt`, 'utf8')).toBe('A\n');
  expect((await file('unstaged', 'new.txt')).kind).toBe('untracked');
  await updateIndex(platform, root, [await file('unstaged', 'new.txt')], 'stage');
  await writeFile(`${root}/new.txt`, 'B\n');
  expect((await diff(platform, root, 'new.txt', { index: 'staged' })).raw).toContain('+A');
  expect((await diff(platform, root, 'new.txt', { index: 'unstaged' })).raw).toContain('+B');
  await commitIndex(platform, root, 'Add version A');
  expect(await git('show', 'HEAD:new.txt')).toBe('A\n');
  expect((await file('unstaged', 'new.txt')).kind).toBe('modified');

  await git('mv', 'new.txt', 'renamed.txt');
  const rename = await file('staged', 'renamed.txt');
  expect(rename.origPath).toBe('new.txt');
  await updateIndex(platform, root, [rename], 'unstage');
  expect(await readFile(`${root}/renamed.txt`, 'utf8')).toBe('B\n');
  expect((await file('unstaged', 'new.txt')).kind).toBe('deleted');
  await updateIndex(platform, root, [await file('unstaged', 'new.txt')], 'stage');
  await commitIndex(platform, root, 'Delete the old file');
  expect(await git('ls-tree', '--name-only', 'HEAD')).toBe('');
  expect((await file('unstaged', 'renamed.txt')).kind).toBe('untracked');
}));

test('generates a commit request from staged UI text and repository style without other files or credentials', () => inTemp(async root => {
  const platform = createNodePlatform();
  const git = async (...args: string[]) => {
    const result = await runGit(platform, root, args);
    expect(result.code).toBe(0);
    return result.stdout;
  };
  await git('init', '-q');
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await writeFile(`${root}/database.sql`, 'SELECT 1;\n');
  await git('add', 'database.sql');
  await git('commit', '-qm', 'feat(db): Add baseline');
  await writeFile(`${root}/database.sql`, 'UNSTAGED_DATABASE\n');
  await writeFile(`${root}/button.ts`, 'export const label = "Stage changes";\nconst api_key = "super-secret-fixture-value";\n');
  await writeFile(`${root}/fixture.txt`, '-----BEGIN PRIVATE KEY-----\nmultiline-key-fixture-value\n-----END PRIVATE KEY-----\n');
  await writeFile(`${root}/package-lock.json`, 'LOCKFILE_DATA\n');
  await writeFile(`${root}/bundle`, Buffer.from('\0BINARY_DATA'));
  await git('add', 'button.ts', 'fixture.txt', 'package-lock.json', 'bundle');
  const head = await git('rev-parse', 'HEAD');
  const prompt = await commitMessagePrompt(platform, root);
  expect(prompt).toContain('Stage changes');
  expect(prompt).toContain('Conventional Commits dengan cakupan');
  expect(prompt).toContain('[disembunyikan]');
  for (const hidden of ['database.sql', 'UNSTAGED_DATABASE', 'package-lock.json', 'LOCKFILE_DATA', 'BINARY_DATA', 'super-secret-fixture-value', 'multiline-key-fixture-value', 'Add baseline']) {
    expect(prompt).not.toContain(hidden);
  }
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await git('diff', '--cached', '--name-only')).toContain('button.ts');
}));

test('rejects external file symlinks and symlinked parents with a matching path prefix', () => inTemp(async root => {
  const platform = createNodePlatform();
  const trashed: string[] = [];
  platform.fs.trash = async path => { trashed.push(path); };
  const cwd = `${root}/repo`;
  const sibling = `${root}/repo-copy`;
  await mkdir(cwd);
  await mkdir(sibling);
  await writeFile(`${sibling}/note.txt`, 'external');
  await symlink(`${sibling}/note.txt`, `${cwd}/note.txt`);
  await symlink(sibling, `${cwd}/linked`);
  for (const path of ['note.txt', 'linked/note.txt']) {
    await expect(discard(platform, cwd, path, { untracked: true })).rejects.toThrow('tidak aman');
    await expect(diff(platform, cwd, path, { untracked: true })).rejects.toThrow('tidak aman');
  }
  expect(trashed).toEqual([]);
  expect(await readFile(`${sibling}/note.txt`, 'utf8')).toBe('external');
}));

test('surfaces fatal Git errors other than non-repositories', async () => {
  const { platform } = makeMockPlatform({
    runImpl: () => ({ stdout: '', stderr: 'fatal: detected dubious ownership', code: 128 }),
  });
  await expect(status(platform, '/tmp/proj')).rejects.toThrow('dubious ownership');
});

test('binary files preview as a notice, not as bytes, for both untracked and tracked changes', () => inTemp(async root => {
  const platform = createNodePlatform();
  const git = (args: string[]) => platform.proc.run('/usr/bin/git', args, { cwd: root });
  expect((await git(['init', '-q'])).code).toBe(0);
  await writeFile(`${root}/notes.txt`, 'plain text\n');
  await writeFile(`${root}/logo.bin`, Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a]));
  expect((await git(['add', 'notes.txt', 'logo.bin'])).code).toBe(0);
  expect((await git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init'])).code).toBe(0);

  await writeFile(`${root}/logo.bin`, Uint8Array.from([0x00, 0x01, 0x02, 0x03]));
  const tracked = await diff(platform, root, 'logo.bin');
  expect(tracked.binary).toBe(true);
  expect(tracked.lines).toEqual([]);

  await writeFile(`${root}/photo.png`, Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a]));
  const untracked = await diff(platform, root, 'photo.png', { untracked: true });
  expect(untracked.binary).toBe(true);
  expect(untracked.lines).toEqual([]);

  await writeFile(`${root}/readme.md`, '# Judul\n');
  const text = await diff(platform, root, 'readme.md', { untracked: true });
  expect(text.binary).toBeUndefined();
  expect(text.lines.map(line => line.text)).toEqual(['# Judul']);
}));

test('commit handles rename, staged deletion, replaced deleted file, and combined changes in a real repo', () => inTemp(async root => {
  const platform = createNodePlatform();
  const git = async (...args: string[]) => {
    const res = await platform.proc.run('/usr/bin/git', args, { cwd: root });
    if (res.code !== 0) throw new Error(res.stderr || res.stdout);
    return res.stdout;
  };
  await git('init', '-q');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test');
  await writeFile(`${root}/a.txt`, 'alpha\n');
  await writeFile(`${root}/b.txt`, 'beta\n');
  await writeFile(`${root}/c.txt`, 'gamma\n');
  await writeFile(`${root}/d.txt`, 'delta\n');
  await writeFile(`${root}/e.txt`, 'epsilon\n');
  await git('add', '-A');
  await git('commit', '-q', '--no-gpg-sign', '-m', 'awal');

  // Rename only: commit must contain z.txt and not a.txt.
  await git('mv', 'a.txt', 'z.txt');
  await commit(platform, root, 'rename', ['z.txt'], { addPaths: ['z.txt'], origPaths: ['a.txt'] });
  expect((await git('diff-tree', '--no-commit-id', '--name-status', '-M', '-r', 'HEAD')).trim()).toBe('R100\ta.txt\tz.txt');
  expect((await git('ls-tree', '--name-only', 'HEAD')).trim().split('\n')).not.toContain('a.txt');
  expect((await git('status', '--porcelain')).trim()).toBe('');

  // Staged deletion only: skip git add and commit the removal.
  await git('rm', '-q', 'b.txt');
  await commit(platform, root, 'delete b', ['b.txt'], { addPaths: [] });
  expect((await git('ls-tree', '--name-only', 'HEAD')).trim().split('\n')).not.toContain('b.txt');
  expect((await git('status', '--porcelain')).trim()).toBe('');

  // Combined: rename + staged delete + unstaged edit + new file + replaced staged deletion (D  e.txt + ?? e.txt).
  await git('mv', 'c.txt', 'c-renamed.txt');
  await git('rm', '-q', 'd.txt');
  await git('rm', '-q', 'e.txt');
  await writeFile(`${root}/e.txt`, 'epsilon replaced\n');
  await writeFile(`${root}/z.txt`, 'alpha edited\n');
  await writeFile(`${root}/baru.txt`, 'new\n');
  const st = await status(platform, root);
  const addPaths = st.files.filter(f => !(f.x === 'D' && f.y === ' ')).map(f => f.path);
  const origPaths = st.files.flatMap(f => (f.origPath && (f.x === 'R' || f.y === 'R') ? [f.origPath] : []));
  await commit(platform, root, 'combined', st.files.map(f => f.path), { addPaths, origPaths });
  expect((await git('status', '--porcelain')).trim()).toBe('');
  const tree = (await git('ls-tree', '--name-only', 'HEAD')).trim().split('\n').sort();
  expect(tree).toEqual(['baru.txt', 'c-renamed.txt', 'e.txt', 'z.txt']);
  expect(await readFile(`${root}/e.txt`, 'utf8')).toBe('epsilon replaced\n');
}));
