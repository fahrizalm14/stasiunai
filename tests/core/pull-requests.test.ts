import { expect, test } from 'bun:test';
import {
  classifyGhError, currentPullRequest, mergeWhenReady, prStateOf, summarizeChecks,
} from '../../src/core/pull-requests.js';
import type { ExecResult, RunOptions } from '../../src/platform/contract.js';
import { mockExecResult, mockPlatform } from '../platform/mock.js';

/** Platform whose proc.run replies with the queued results and records each call. */
function fakePlatform(...replies: Array<Partial<ExecResult>>) {
  const calls: Array<{ cmd: string; args: string[]; opts?: RunOptions }> = [];
  const platform = mockPlatform({
    fs: { home: async () => '/home/tester' },
    proc: {
      run: async (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return mockExecResult(replies.shift());
      },
    },
  });
  return Object.assign(platform, { calls });
}

const prJson = {
  number: 85,
  title: 'fix: side chat',
  url: 'https://github.com/o/r/pull/85',
  state: 'OPEN',
  isDraft: false,
  statusCheckRollup: [
    { conclusion: 'SUCCESS', status: 'COMPLETED' },
    { conclusion: 'FAILURE', status: 'COMPLETED' },
    { status: 'IN_PROGRESS', conclusion: '' },
    { state: 'PENDING' },
  ],
};

test('summarizeChecks counts CheckRuns and commit statuses; unfinished checks are pending', () => {
  expect(summarizeChecks(prJson.statusCheckRollup)).toEqual({ passed: 1, failed: 1, pending: 2 });
  expect(summarizeChecks(undefined)).toEqual({ passed: 0, failed: 0, pending: 0 });
  expect(summarizeChecks([{ conclusion: 'SKIPPED' }, { state: 'ERROR' }])).toEqual({ passed: 1, failed: 1, pending: 0 });
});

test('prStateOf separates draft, open, merged, and closed', () => {
  expect(prStateOf({ state: 'OPEN', isDraft: true })).toBe('draft');
  expect(prStateOf({ state: 'OPEN', isDraft: false })).toBe('open');
  expect(prStateOf({ state: 'MERGED' })).toBe('merged');
  expect(prStateOf({ state: 'CLOSED' })).toBe('closed');
  expect(prStateOf({ state: 'weird' })).toBe('unknown');
});

test('classifyGhError maps known gh messages and falls back to error', () => {
  expect(classifyGhError('no pull requests found for branch "x"')).toBe('none');
  expect(classifyGhError('env: gh: No such file or directory')).toBe('no-gh');
  expect(classifyGhError('To get started with GitHub CLI, please run:  gh auth login')).toBe('not-auth');
  expect(classifyGhError('fatal: not a git repository')).toBe('not-repo');
  expect(classifyGhError('none of the git remotes configured')).toBe('no-remote');
  expect(classifyGhError('something unexpected')).toBe('error');
});

test('currentPullRequest returns a summary from gh pr view JSON', async () => {
  const platform = fakePlatform({ code: 0, stdout: JSON.stringify(prJson), stderr: '' });
  const result = await currentPullRequest(platform, '/repo');
  expect(result).toEqual({
    kind: 'ok',
    pr: {
      number: 85,
      title: 'fix: side chat',
      url: 'https://github.com/o/r/pull/85',
      state: 'open',
      checks: { passed: 1, failed: 1, pending: 2 },
    },
  });
  expect(platform.calls[0].cmd).toBe('/usr/bin/env');
  expect(platform.calls[0].args.slice(0, 3)).toEqual(['gh', 'pr', 'view']);
  expect(platform.calls[0].opts?.cwd).toBe('/repo');
});

test('currentPullRequest reports missing PR, missing gh, and login problems as kinds with messages', async () => {
  const none = await currentPullRequest(fakePlatform({ code: 1, stdout: '', stderr: 'no pull requests found for branch "x"' }), '/repo');
  expect(none.kind).toBe('none');
  if (none.kind === 'ok') throw new Error('Expected failure status');
  expect(none.message).toMatch(/Belum ada/);

  const noGh = await currentPullRequest(fakePlatform({ code: 127, stdout: '', stderr: 'env: gh: No such file or directory' }), '/repo');
  expect(noGh.kind).toBe('no-gh');

  const auth = await currentPullRequest(fakePlatform({ code: 4, stdout: '', stderr: 'gh auth login' }), '/repo');
  expect(auth.kind).toBe('not-auth');
});

test('currentPullRequest treats unreadable JSON or missing fields as an error', async () => {
  expect((await currentPullRequest(fakePlatform({ code: 0, stdout: 'bukan json', stderr: '' }), '/repo')).kind).toBe('error');
  expect((await currentPullRequest(fakePlatform({ code: 0, stdout: '{"title":"x"}', stderr: '' }), '/repo')).kind).toBe('error');
});

test('mergeWhenReady runs gh pr merge with --auto --squash and rejects invalid numbers', async () => {
  const platform = fakePlatform({ code: 0, stdout: '', stderr: '' });
  await mergeWhenReady(platform, '/repo', 85);
  expect(platform.calls[0].args).toEqual(['gh', 'pr', 'merge', '85', '--auto', '--squash']);

  await expect(mergeWhenReady(fakePlatform(), '/repo', 0)).rejects.toThrow('Nomor PR tidak valid.');
  await expect(mergeWhenReady(fakePlatform(), '/repo', 1.5)).rejects.toThrow('Nomor PR tidak valid.');
});

test('mergeWhenReady surfaces gh stderr when auto-merge is refused', async () => {
  const platform = fakePlatform({ code: 1, stdout: '', stderr: 'Pull request is not mergeable\n' });
  await expect(mergeWhenReady(platform, '/repo', 85)).rejects.toThrow('Pull request is not mergeable');
});
