import { expect, test } from 'bun:test';
import { readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { createWorktree, inspectRepo } from '../../src/core/worktree.js';
import { carryUncommitted } from '../../src/core/worktree-include.js';
import { handoffToProject } from '../../src/core/worktree-return.js';
import { inTemp } from '../temp.js';
import type { Platform } from '../../src/platform/contract.js';
import { must } from '../platform/mock.js';

const git = (platform: Platform, cwd: string, ...args: string[]) =>
  platform.proc.run('/usr/bin/git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd });

// Latin-1 "é" is the single byte 0xE9, which is not valid UTF-8.
const latin = (text: string) => Buffer.from(text, 'latin1');
const BINARY = Buffer.from([0, 1, 2, 0xff, 0xfe, 0, 3]);

async function createEnv(rawRoot: string, config: [string, string][] = []) {
  const root = await realpath(rawRoot);
  const base = createNodePlatform();
  const platform: Platform = { ...base, fs: { ...base.fs, home: async () => root } };
  const repo = `${root}/repo`;
  await platform.fs.mkdirp(repo);
  await git(platform, repo, 'init', '-q');
  await writeFile(`${repo}/latin.txt`, latin('café\n'));
  await writeFile(`${repo}/data.bin`, BINARY);
  await writeFile(`${repo}/pindah.txt`, 'isi yang dipindah\n');
  await writeFile(`${repo}/hapus.txt`, 'akan dihapus\n');
  await git(platform, repo, 'add', '-A');
  await git(platform, repo, 'commit', '-q', '-m', 'awal');
  for (const [key, value] of config) await git(platform, repo, 'config', key, value);
  const info = must(await inspectRepo(platform, repo), 'repo info');
  const worktree = await createWorktree(platform, { repo, base: info.head, conversationId: 'chat-patch' });
  const leftovers = () => readdir(`${root}/.stasiunai/tmp`).catch(() => [] as string[]);
  return { platform, repo, worktree, leftovers };
}

async function change(platform: Platform, folder: string) {
  await writeFile(`${folder}/latin.txt`, latin('café baru é\n'));
  await writeFile(`${folder}/data.bin`, Buffer.concat([BINARY, BINARY]));
  await rename(`${folder}/pindah.txt`, `${folder}/tujuan.txt`);
  await git(platform, folder, 'add', '-A');
  await unlink(`${folder}/hapus.txt`);
}

async function expectChanged(platform: Platform, folder: string) {
  expect(await readFile(`${folder}/latin.txt`)).toEqual(latin('café baru é\n'));
  expect(await readFile(`${folder}/data.bin`)).toEqual(Buffer.concat([BINARY, BINARY]));
  expect(await readFile(`${folder}/tujuan.txt`, 'utf8')).toBe('isi yang dipindah\n');
  expect(await platform.fs.exists(`${folder}/pindah.txt`)).toBe(false);
  expect(await platform.fs.exists(`${folder}/hapus.txt`)).toBe(false);
}

const SETTINGS: [string, [string, string][]][] = [
  ['default settings', []],
  ['diff.external', [['diff.external', '/usr/bin/true']]],
  ['diff.noprefix', [['diff.noprefix', 'true']]],
  ['color.ui=always and diff.relative', [['color.ui', 'always'], ['diff.relative', 'true']]],
];

for (const [label, config] of SETTINGS) {
  test(`changes move to a new worktree byte for byte with ${label}`, () => inTemp(async root => {
    const env = await createEnv(root, config);
    await change(env.platform, env.repo);
    expect(await carryUncommitted(env.platform, { repo: env.repo, worktree: env.worktree.path })).toMatchObject({ applied: true });
    await expectChanged(env.platform, env.worktree.path);
    expect(await env.leftovers()).toEqual([]);
  }));

  test(`changes return to the project byte for byte with ${label}`, () => inTemp(async root => {
    const env = await createEnv(root, config);
    await change(env.platform, env.worktree.path);
    expect(await handoffToProject(env.platform, env.worktree)).toMatchObject({ applied: true });
    await expectChanged(env.platform, env.repo);
    expect(await env.leftovers()).toEqual([]);
  }));
}

test('no changes skips git apply and leaves no patch file', () => inTemp(async root => {
  const env = await createEnv(root);
  expect(await carryUncommitted(env.platform, { repo: env.repo, worktree: env.worktree.path }))
    .toEqual({ applied: false, copied: 0 });
  await expect(handoffToProject(env.platform, env.worktree)).rejects.toThrow('Tidak ada perubahan');
  expect(await env.leftovers()).toEqual([]);
}));

test('a real conflict is rejected before the project changes and leaves no patch file', () => inTemp(async root => {
  const env = await createEnv(root);
  await change(env.platform, env.worktree.path);
  await writeFile(`${env.repo}/latin.txt`, latin('isi proyé\n'));
  await expect(handoffToProject(env.platform, env.worktree)).rejects.toThrow('Konflik handoff');
  expect(await readFile(`${env.repo}/latin.txt`)).toEqual(latin('isi proyé\n'));
  expect(await env.platform.fs.exists(`${env.repo}/hapus.txt`)).toBe(true);
  expect(await env.leftovers()).toEqual([]);
}));

for (const revertFails of [false, true]) {
  test(`a failed copy reverts the patch${revertFails ? ' or reports a partly changed project' : ''}`, () => inTemp(async root => {
    const env = await createEnv(root);
    await change(env.platform, env.worktree.path);
    await writeFile(`${env.worktree.path}/ekstra.txt`, 'file baru\n');
    const failing: Platform = {
      ...env.platform,
      proc: {
        ...env.platform.proc,
        run: (cmd, args, opts) => cmd === '/bin/cp' || (revertFails && args.includes('-R'))
          ? Promise.resolve({ code: 1, stdout: '', stderr: '', signal: null, truncated: false })
          : env.platform.proc.run(cmd, args, opts),
      },
    };
    const error = await handoffToProject(failing, env.worktree).then(() => null, (e: Error) => e);
    expect(error?.message).toContain('Gagal menyalin ekstra.txt');
    expect(error?.message.includes('berubah sebagian')).toBe(revertFails);
    expect(await readFile(`${env.repo}/latin.txt`)).toEqual(latin(revertFails ? 'café baru é\n' : 'café\n'));
    expect(await env.leftovers()).toEqual([]);
  }));
}
