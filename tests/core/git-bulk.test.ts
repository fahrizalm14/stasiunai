import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { commit, NO_HEAD_DISCARD, status } from '../../src/core/git.js';
import { discardMany, type DiscardItem } from '../../src/core/git-bulk.js';
import { batchPaths, BATCH_MAX_PATHS } from '../../src/core/path-batches.js';
import { inTemp } from '../temp.js';

const platform = createNodePlatform();
const names = Array.from({ length: 450 }, (_, i) => `f${String(i).padStart(3, '0')}.txt`);
const tracked: DiscardItem[] = names.map(path => ({ path, untracked: false }));

async function git(cwd: string, ...args: string[]): Promise<void> {
  const res = await platform.proc.run('/usr/bin/git', args, { cwd });
  if (res.code !== 0) throw new Error(res.stderr);
}

async function repoWithChanges(dir: string): Promise<void> {
  await git(dir, 'init', '-q');
  await git(dir, 'config', 'user.email', 'test@example.com');
  await git(dir, 'config', 'user.name', 'Test');
  await Promise.all(names.map(name => writeFile(`${dir}/${name}`, 'asli\n')));
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '--no-gpg-sign', '-m', 'awal');
  await Promise.all(names.map(name => writeFile(`${dir}/${name}`, 'ubah\n')));
}

const changed = async (dir: string) => (await status(platform, dir)).files.length;

describe('bulk discard', () => {
  test('batches stay within the limits', () => {
    expect(batchPaths(names).map(batch => batch.length)).toEqual([BATCH_MAX_PATHS, BATCH_MAX_PATHS, 50]);
    expect(batchPaths(['x'.repeat(30_000), 'y'.repeat(30_000)])).toHaveLength(2);
    expect(batchPaths([])).toEqual([]);
  });

  test('restores every tracked file and reports progress', () => inTemp(async dir => {
    await repoWithChanges(dir);
    const progress: number[] = [];
    const result = await discardMany(platform, dir, tracked, { onProgress: done => progress.push(done) });
    expect(result).toEqual({ total: 450, done: 450, failed: [], stopped: false });
    expect(progress.at(-1)).toBe(450);
    expect(await changed(dir)).toBe(0);
  }));

  test('stopping leaves the unprocessed files unchanged', () => inTemp(async dir => {
    await repoWithChanges(dir);
    let stop = false;
    const result = await discardMany(platform, dir, tracked, {
      onProgress: done => { stop = done >= BATCH_MAX_PATHS; },
      shouldStop: () => stop,
    });
    expect(result).toMatchObject({ done: BATCH_MAX_PATHS, stopped: true, failed: [] });
    expect(await changed(dir)).toBe(450 - BATCH_MAX_PATHS);
    expect(await readFile(`${dir}/${names.at(-1)}`, 'utf8')).toBe('ubah\n');
  }));

  test('a file Git cannot restore fails alone', () => inTemp(async dir => {
    await repoWithChanges(dir);
    await mkdir(`${dir}/kunci`);
    await writeFile(`${dir}/kunci/g.txt`, 'asli\n');
    await git(dir, 'add', 'kunci');
    await git(dir, 'commit', '-q', '--no-gpg-sign', '-m', 'kunci', '--', 'kunci');
    await writeFile(`${dir}/kunci/g.txt`, 'ubah\n');
    await chmod(`${dir}/kunci`, 0o555);
    try {
      const result = await discardMany(platform, dir, [
        ...tracked.slice(0, 3),
        { path: 'kunci/g.txt', untracked: false },
        { path: '../luar.txt', untracked: false },
        { path: 'juga-tidak-ada.txt', untracked: true },
      ]);
      expect(result.done).toBe(3);
      expect(result.failed.map(failure => failure.path).sort()).toEqual(['../luar.txt', 'juga-tidak-ada.txt', 'kunci/g.txt']);
      expect(await changed(dir)).toBe(448);
    } finally {
      await chmod(`${dir}/kunci`, 0o755);
    }
  }));

  test('commits a selection larger than one argument batch', () => inTemp(async dir => {
    await repoWithChanges(dir);
    await writeFile(`${dir}/baru.txt`, 'baru\n');
    await commit(platform, dir, 'banyak', [...names, 'baru.txt']);
    expect(await changed(dir)).toBe(0);
    expect((await readdir(dir)).length).toBe(452);
  }));

  test('discards rename, staged add, AD, and combined changes cleanly', () => inTemp(async dir => {
    const trashed: string[] = [];
    const spyPlatform = {
      ...platform,
      fs: { ...platform.fs, async trash(path: string) { trashed.push(path); await unlink(path); } },
    };
    await git(dir, 'init', '-q');
    await git(dir, 'config', 'user.email', 'test@example.com');
    await git(dir, 'config', 'user.name', 'Test');
    await writeFile(`${dir}/a.txt`, 'alpha\n');
    await writeFile(`${dir}/b.txt`, 'beta\n');
    await writeFile(`${dir}/c.txt`, 'gamma\n');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '--no-gpg-sign', '-m', 'awal');

    // Rename discard restores a.txt and removes z.txt, counting as 1 item.
    await git(dir, 'mv', 'a.txt', 'z.txt');
    const renameProgress: number[] = [];
    const renameRes = await discardMany(spyPlatform, dir, [
      { path: 'z.txt', untracked: false, origPath: 'a.txt' },
    ], { onProgress: done => renameProgress.push(done) });
    expect(renameRes).toEqual({ total: 1, done: 1, failed: [], stopped: false });
    expect(renameProgress.at(-1)).toBe(1);
    expect(await readFile(`${dir}/a.txt`, 'utf8')).toBe('alpha\n');
    expect((await readdir(dir)).sort()).toEqual(['.git', 'a.txt', 'b.txt', 'c.txt']);
    expect((await platform.proc.run('/usr/bin/git', ['status', '--porcelain'], { cwd: dir })).stdout.trim()).toBe('');

    // Staged new file is unstaged and moved to Trash.
    await writeFile(`${dir}/baru.txt`, 'new\n');
    await git(dir, 'add', 'baru.txt');
    const addRes = await discardMany(spyPlatform, dir, [{ path: 'baru.txt', untracked: false, stagedAdded: true }]);
    expect(addRes).toEqual({ total: 1, done: 1, failed: [], stopped: false });
    expect(trashed).toHaveLength(1);
    expect(trashed[0].endsWith('/baru.txt')).toBe(true);
    expect((await platform.proc.run('/usr/bin/git', ['status', '--porcelain'], { cwd: dir })).stdout.trim()).toBe('');

    // Combined: rename + staged delete + staged add + AD + modified + untracked.
    await git(dir, 'mv', 'a.txt', 'a-new.txt');
    await git(dir, 'rm', '-q', 'b.txt');
    await writeFile(`${dir}/c.txt`, 'gamma edited\n');
    await writeFile(`${dir}/staged-new.txt`, 'sn\n');
    await git(dir, 'add', 'staged-new.txt');
    await writeFile(`${dir}/staged-gone.txt`, 'sg\n');
    await git(dir, 'add', 'staged-gone.txt');
    await unlink(`${dir}/staged-gone.txt`);
    await writeFile(`${dir}/untracked.txt`, 'ut\n');
    const combinedRes = await discardMany(spyPlatform, dir, [
      { path: 'a-new.txt', untracked: false, origPath: 'a.txt' },
      { path: 'b.txt', untracked: false },
      { path: 'c.txt', untracked: false },
      { path: 'staged-new.txt', untracked: false, stagedAdded: true },
      { path: 'staged-gone.txt', untracked: false, stagedAdded: true },
      { path: 'untracked.txt', untracked: true },
    ]);
    expect(combinedRes).toEqual({ total: 6, done: 6, failed: [], stopped: false });
    expect(trashed.map(p => p.split('/').pop())).toEqual(['baru.txt', 'staged-new.txt', 'untracked.txt']);
    expect((await platform.proc.run('/usr/bin/git', ['status', '--porcelain'], { cwd: dir })).stdout.trim()).toBe('');
    expect(await readFile(`${dir}/a.txt`, 'utf8')).toBe('alpha\n');
    expect(await readFile(`${dir}/b.txt`, 'utf8')).toBe('beta\n');
    expect(await readFile(`${dir}/c.txt`, 'utf8')).toBe('gamma\n');
  }));

  test('keeps rename pair in the same batch and handles staged-delete/rename in large commit', () => inTemp(async dir => {
    const trashed: string[] = [];
    const spyPlatform = {
      ...platform,
      fs: { ...platform.fs, async trash(path: string) { trashed.push(path); await unlink(path); } },
    };
    await repoWithChanges(dir);
    await git(dir, 'mv', names[BATCH_MAX_PATHS - 1], 'renamed-edge.txt');
    await git(dir, 'rm', '-fq', names[BATCH_MAX_PATHS]);
    await writeFile(`${dir}/staged-extra.txt`, 'extra\n');
    await git(dir, 'add', 'staged-extra.txt');

    const items: DiscardItem[] = names.map((path, i) => {
      if (i === BATCH_MAX_PATHS - 1) return { path: 'renamed-edge.txt', untracked: false, origPath: path };
      return { path, untracked: false };
    });
    items.push({ path: 'staged-extra.txt', untracked: false, stagedAdded: true });

    const discardRes = await discardMany(spyPlatform, dir, items);
    expect(discardRes).toEqual({ total: items.length, done: items.length, failed: [], stopped: false });
    expect(trashed).toHaveLength(1);
    expect(trashed[0].endsWith('/staged-extra.txt')).toBe(true);
    expect((await platform.proc.run('/usr/bin/git', ['status', '--porcelain'], { cwd: dir })).stdout.trim()).toBe('');

    // Large commit with rename + staged deletion.
    await Promise.all(names.slice(0, 250).map(name => writeFile(`${dir}/${name}`, 'ubah lagi\n')));
    await git(dir, 'mv', names[250], 'renamed-large.txt');
    await git(dir, 'rm', '-q', names[251]);
    const st = await status(platform, dir);
    const addPaths = st.files.filter(f => !(f.x === 'D' && f.y === ' ')).map(f => f.path);
    const origPaths = st.files.flatMap(f => (f.origPath && (f.x === 'R' || f.y === 'R') ? [f.origPath] : []));
    await commit(platform, dir, 'large mixed', st.files.map(f => f.path), { addPaths, origPaths });
    expect((await platform.proc.run('/usr/bin/git', ['status', '--porcelain'], { cwd: dir })).stdout.trim()).toBe('');
  }), 15_000);

  test('fails staged-added discard with NO_HEAD_DISCARD in an unborn repo', () => inTemp(async dir => {
    await git(dir, 'init', '-q');
    await writeFile(`${dir}/baru.txt`, 'first\n');
    await git(dir, 'add', 'baru.txt');
    const res = await discardMany(platform, dir, [{ path: 'baru.txt', untracked: false, stagedAdded: true }]);
    expect(res.done).toBe(0);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].path).toBe('baru.txt');
    expect(res.failed[0].message).toBe(NO_HEAD_DISCARD);
  }));
});
