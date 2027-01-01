import { expect, test } from 'bun:test';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { checkGhStatus, listGitHubRepos, preferredRepoUrl } from '../../src/core/github-repos.js';
import {
  cloneRepository,
  deriveRepoDirName,
  previewCloneTarget,
  sanitizeCloneError,
  validateCloneDirName,
  validateCloneUrl,
} from '../../src/core/repo-clone.js';
import type { ExecResult, Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';

function ok(stdout = '', stderr = ''): ExecResult {
  return { stdout, stderr, code: 0, signal: null, truncated: false };
}

function fail(code: number, stderr = '', stdout = ''): ExecResult {
  return { stdout, stderr, code, signal: null, truncated: false };
}

test('validateCloneUrl accepts HTTPS and SSH URLs and rejects tokens, flags, and unsafe protocols', () => {
  expect(validateCloneUrl('https://github.com/org/web.git')).toBe('https://github.com/org/web.git');
  expect(validateCloneUrl('https://github.com/org/web')).toBe('https://github.com/org/web');
  expect(validateCloneUrl('git@github.com:org/web.git')).toBe('git@github.com:org/web.git');
  expect(validateCloneUrl('ssh://git@github.com/org/web.git')).toBe('ssh://git@github.com/org/web.git');

  for (const bad of [
    '',
    '--upload-pack=evil',
    '-u',
    'file:///tmp/repo',
    'http://github.com/org/web.git',
    'git://github.com/org/web.git',
    'ext::sh -c id% /tmp/repo',
    'fd::1/repo',
    'https://user:secret@github.com/org/web.git',
    'https://ghp_123456789012345678901234@github.com/org/web.git',
    'ssh://user:pass@github.com/org/web.git',
    'https://github.com/org/web.git?token=abc',
    'https://github.com/org/../web.git',
    'git@github.com:-repo/web.git',
    '/local/path/repo',
  ]) {
    expect(() => validateCloneUrl(bad)).toThrow();
  }
});

test('validateCloneDirName, deriveRepoDirName, previewCloneTarget, and sanitizeCloneError handle edge cases', () => {
  expect(validateCloneDirName('api-service')).toBe('api-service');
  for (const bad of ['', '.', '..', '../escape', 'a/b', 'a\\b', '-flag']) {
    expect(() => validateCloneDirName(bad)).toThrow();
  }
  expect(deriveRepoDirName('https://github.com/acme/web-app.git')).toBe('web-app');
  expect(deriveRepoDirName('git@github.com:acme/api.git/')).toBe('api');
  expect(deriveRepoDirName('https://github.com/acme/-bad.git')).toBe('');
  expect(previewCloneTarget('/Users/dev/work', 'web')).toBe('/Users/dev/work/web');
  expect(previewCloneTarget('/Users/dev/work', '../escape')).toBe('');
  expect(sanitizeCloneError('fatal: unable to access https://user:secret@github.com/a/b with ghp_123456789012345678901234', 128))
    .not.toContain('secret');
  expect(sanitizeCloneError('fatal: token ghp_123456789012345678901234 failed', 128))
    .toContain('[DISENSOR]');
});

test('cloneRepository clones a verified repo, rejects non-empty targets, and preserves user files on failure', () => withStoreDir(async dir => {
  const realDir = await realpath(dir);
  const base = createNodePlatform();
  const origin = `${realDir}/origin`;
  const bare = `${realDir}/origin.git`;
  const destParent = `${realDir}/workspace`;
  await mkdir(origin, { recursive: true });
  await mkdir(destParent, { recursive: true });

  // Create a real local bare repository with an initial commit.
  const run = (cwd: string, args: string[]) => base.proc.run('/usr/bin/git', args, { cwd });
  expect((await run(origin, ['init', '-b', 'main'])).code).toBe(0);
  expect((await run(origin, ['config', 'user.email', 'test@example.com'])).code).toBe(0);
  expect((await run(origin, ['config', 'user.name', 'Test'])).code).toBe(0);
  await writeFile(`${origin}/README.md`, 'hello\n');
  expect((await run(origin, ['add', 'README.md'])).code).toBe(0);
  expect((await run(origin, ['commit', '-m', 'init'])).code).toBe(0);
  expect((await run(realDir, ['clone', '--bare', origin, bare])).code).toBe(0);

  const spawnedArgs: string[][] = [];
  const platform: Platform = {
    ...base,
    fs: { ...base.fs, home: async () => realDir },
    proc: {
      ...base.proc,
      spawn(cmd, args, opts) {
        spawnedArgs.push([cmd, ...args]);
        const rewritten = args.map(arg => arg === 'https://example.test/acme/web.git' ? bare : arg);
        return base.proc.spawn(cmd, rewritten, opts);
      },
    },
  };

  // Successful clone
  const cloned = await cloneRepository(platform, {
    url: 'https://example.test/acme/web.git',
    parentDir: destParent,
    dirName: 'web',
  });
  expect(cloned).toMatchObject({
    path: `${destParent}/web`,
    canonicalPath: `${destParent}/web`,
    root: `${destParent}/web`,
    branch: 'main',
  });
  expect(spawnedArgs[0]).toContain('--');
  expect(spawnedArgs[0]).toContain('core.hooksPath=/dev/null');
  expect(spawnedArgs[0]).toContain('protocol.ext.allow=never');

  // Non-empty target rejected and existing file preserved
  const nonEmpty = `${destParent}/existing`;
  await mkdir(nonEmpty, { recursive: true });
  await writeFile(`${nonEmpty}/keep.txt`, 'important');
  await expect(cloneRepository(platform, {
    url: 'https://example.test/acme/web.git',
    parentDir: destParent,
    dirName: 'existing',
  })).rejects.toThrow('sudah berisi data');
  expect(await base.fs.readText(`${nonEmpty}/keep.txt`)).toBe('important');

  // Symlink target escaping parent directory rejected
  const outside = `${realDir}/outside`;
  await mkdir(outside, { recursive: true });
  await symlink(outside, `${destParent}/link-out`);
  await expect(cloneRepository(platform, {
    url: 'https://example.test/acme/web.git',
    parentDir: destParent,
    dirName: 'link-out',
  })).rejects.toThrow('keluar dari folder induk');

  // Pre-aborted clone stops before running git clone
  const abort = new AbortController();
  abort.abort();
  await expect(cloneRepository(platform, {
    url: 'https://example.test/acme/web.git',
    parentDir: destParent,
    dirName: 'cancelled',
    signal: abort.signal,
  })).rejects.toThrow('dibatalkan');
}));

test('checkGhStatus and listGitHubRepos handle missing gh, unauthenticated gh, protocol preference, and pagination', async () => {
  const base = createNodePlatform();
  let runImpl: (cmd: string, args: string[]) => Promise<ExecResult>;
  const platform: Platform = {
    ...base,
    fs: { ...base.fs, home: async () => '/tmp' },
    proc: {
      ...base.proc,
      run: (cmd, args) => runImpl(cmd, args),
    },
  };

  runImpl = async () => fail(127, 'env: gh: No such file or directory');
  expect(await checkGhStatus(platform)).toMatchObject({ state: 'no-gh' });

  runImpl = async () => fail(1, 'You are not logged into any GitHub hosts. Run gh auth login to authenticate.');
  expect(await checkGhStatus(platform)).toMatchObject({ state: 'not-auth' });

  const calls: string[][] = [];
  runImpl = async (_cmd, args) => {
    calls.push(args);
    if (args[1] === 'auth') return ok('Logged in');
    if (args[1] === 'config') return ok('ssh\n');
    if (args[1] === 'org') return ok('acme-org\n-invalid\nteam-two\n');
    if (args[1] === 'repo') {
      return ok(JSON.stringify([
        { nameWithOwner: 'acme-org/web', url: 'https://github.com/acme-org/web', sshUrl: 'git@github.com:acme-org/web.git', isPrivate: true },
        { nameWithOwner: 'acme-org/api', url: 'https://github.com/acme-org/api', sshUrl: 'git@github.com:acme-org/api.git', isPrivate: false },
        { nameWithOwner: 'bad name', url: 'file:///etc/passwd', sshUrl: '', isPrivate: false },
        { nameWithOwner: 'acme-org/extra', url: 'https://github.com/acme-org/extra', sshUrl: 'git@github.com:acme-org/extra.git', isPrivate: false },
      ]));
    }
    return fail(1, 'unexpected');
  };

  const status = await checkGhStatus(platform);
  expect(status).toEqual({ state: 'ready', protocol: 'ssh', owners: ['acme-org', 'team-two'] });

  await expect(listGitHubRepos(platform, { owner: '-evil' })).rejects.toThrow('tidak valid');

  const listed = await listGitHubRepos(platform, { owner: 'acme-org', limit: 2 });
  expect(listed.truncated).toBe(true);
  expect(listed.limit).toBe(2);
  expect(listed.repos).toHaveLength(2);
  expect(preferredRepoUrl(listed.repos[0]!, 'ssh')).toBe('git@github.com:acme-org/web.git');
  expect(preferredRepoUrl(listed.repos[0]!, 'https')).toBe('https://github.com/acme-org/web');
  expect(calls.some(args => args.join(' ') === 'gh repo list acme-org --limit 3 --json nameWithOwner,url,sshUrl,isPrivate')).toBe(true);
});
