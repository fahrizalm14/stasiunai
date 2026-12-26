import { expect, test } from 'bun:test';
import { commitDetail, parseGraphLog, parseNameStatusZ } from '../../src/core/git-log.js';
import { mockPlatform } from '../platform/mock.js';

const FS = '\x1f';
const RS = '\x1e';

test('parseGraphLog reads hash, parents, refs, author, date, and subject', () => {
  const stdout = [
    `aaaaaaa1111111111111111111111111111111111${FS}bbbbbbb2222222222222222222222222222222222 ccccccc3333333333333333333333333333333333${FS}HEAD -> main, origin/main${FS}Ana${FS}2026-12-18T10:00:00+07:00${FS}Merge pull request #1${RS}`,
    `\nbbbbbbb2222222222222222222222222222222222${FS}${FS}tag: v1${FS}Budi${FS}2026-12-17T09:00:00+07:00${FS}Initial commit${RS}`,
  ].join('');
  const commits = parseGraphLog(stdout);
  expect(commits).toHaveLength(2);
  expect(commits[0]).toMatchObject({
    short: 'aaaaaaa',
    parents: ['bbbbbbb2222222222222222222222222222222222', 'ccccccc3333333333333333333333333333333333'],
    refs: ['HEAD -> main', 'origin/main'],
    author: 'Ana',
    subject: 'Merge pull request #1',
  });
  expect(commits[1]?.parents).toEqual([]);
  expect(commits[1]?.refs).toEqual(['tag: v1']);
});

test('parseGraphLog skips records without a valid hash', () => {
  expect(parseGraphLog(`not-a-hash${FS}${FS}${FS}x${FS}y${FS}z${RS}`)).toEqual([]);
  expect(parseGraphLog('')).toEqual([]);
});

test('parseNameStatusZ handles plain, added, and renamed paths', () => {
  const stdout = ['M', 'src/a.js', 'A', 'docs/b.md', 'R100', 'old.js', 'new.js', ''].join('\0');
  expect(parseNameStatusZ(stdout)).toEqual([
    { status: 'M', path: 'src/a.js' },
    { status: 'A', path: 'docs/b.md' },
    { status: 'R', path: 'new.js', origPath: 'old.js' },
  ]);
});

test('commitDetail rejects anything that is not a plain hash before running git', async () => {
  const platform = mockPlatform({ fs: { home: async () => '/home/x' }, proc: { run: async () => { throw new Error('should not run'); } } });
  await expect(commitDetail(platform, '~', '--output=/tmp/x')).rejects.toThrow('Hash commit tidak valid');
  await expect(commitDetail(platform, '~', '')).rejects.toThrow('Hash commit tidak valid');
});
