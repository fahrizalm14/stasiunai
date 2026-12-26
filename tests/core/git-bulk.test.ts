import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { commit, status } from '../../src/core/git.js';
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
});
