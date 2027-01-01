import { expect, test } from 'bun:test';
import { realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import type { ExecResult, Platform } from '../../src/platform/contract.js';
import { inTemp } from '../temp.js';
import { fetchRemote, pullFastForward, pushBranch, repoOverview, switchBranch } from '../../src/core/git-branches.js';
import {
  planCommits, planPullRequests, runCommitJobs, runPullRequestJobs,
  type CommitJob, type CommitPlan, type PullRequestJob, type PullRequestPlan,
} from '../../src/core/git-multi.js';

const base = createNodePlatform();
const git = async (cwd: string, ...args: string[]) => {
  const res = await base.proc.run('/usr/bin/git', args, { cwd });
  if (res.code !== 0) throw new Error(res.stderr);
  return res.stdout.trim();
};
const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '', signal: null, truncated: false });
const fail = (stderr: string): ExecResult => ({ code: 1, stdout: '', stderr, signal: null, truncated: false });

async function repoWithRemote(root: string, name: string): Promise<string> {
  const dir = `${root}/${name}`;
  await base.fs.mkdirp(dir);
  await git(root, 'init', '-q', '--bare', '-b', 'main', `${root}/${name}.git`);
  await git(dir, 'init', '-q', '-b', 'main');
  await git(dir, 'config', 'user.email', 't@t');
  await git(dir, 'config', 'user.name', 't');
  await writeFile(`${dir}/a.txt`, 'a\n');
  await git(dir, 'add', '.');
  await git(dir, 'commit', '-q', '-m', 'awal');
  await git(dir, 'remote', 'add', 'origin', `${root}/${name}.git`);
  await git(dir, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

const commitJob = (plan: CommitPlan, extra: Partial<CommitJob> = {}): CommitJob => ({
  plan, message: `ubah ${plan.repo.name}`, newBranch: null, status: 'pending', error: null, commit: null, attempt: null, ...extra,
});
const prJob = (plan: PullRequestPlan, extra: Partial<PullRequestJob> = {}): PullRequestJob => ({
  plan, title: plan.title, body: '', base: plan.base, newBranch: null, status: 'pending', error: null, url: null, branch: null, ...extra,
});
const ref = (path: string) => ({ id: path, name: path.slice(path.lastIndexOf('/') + 1), path });
const commits = async (dir: string) => Number(await git(dir, 'rev-list', '--count', 'HEAD'));

test('a partly failed commit run keeps the success and retries only the failed repo', () => inTemp(async raw => {
  const root = await realpath(raw);
  const a = await repoWithRemote(root, 'a');
  const b = await repoWithRemote(root, 'b');
  await writeFile(`${a}/a.txt`, 'baru\n');
  await writeFile(`${b}/new.txt`, 'baru\n');
  await base.fs.mkdirp(`${a}/sub`);
  let breakB = true;
  const platform: Platform = { ...base, proc: { ...base.proc, run: (bin, args, opts) => (
    breakB && opts?.cwd === b && args?.includes('commit') ? Promise.resolve(fail('ditolak')) : base.proc.run(bin, args, opts)) } };

  // A subfolder shares its repo's checkout and a plain folder is never offered.
  const plans = await planCommits(platform, [ref(a), ref(`${a}/sub`), ref(b), ref('/usr/share')]);
  expect(plans.map(plan => [plan.repo.name, plan.branch, plan.files.length])).toEqual([['a, sub', 'main', 1], ['b', 'main', 1]]);
  const jobs = plans.map(plan => commitJob(plan));
  await runCommitJobs(platform, jobs);
  expect(jobs.map(job => job.status)).toEqual(['done', 'failed']);
  expect(jobs[1]?.error).toContain('ditolak');

  breakB = false;
  await runCommitJobs(platform, jobs);
  expect(jobs.map(job => job.status)).toEqual(['done', 'done']);
  expect([await commits(a), await commits(b)]).toEqual([2, 2]);
}));

test('a commit that succeeded without reporting back is recognised instead of repeated', () => inTemp(async raw => {
  const a = await repoWithRemote(await realpath(raw), 'a');
  await writeFile(`${a}/a.txt`, 'baru\n');
  let lost = false;
  const platform: Platform = { ...base, proc: { ...base.proc, run: async (bin, args, opts) => {
    if (lost && args?.includes('rev-parse')) return fail('mati');
    const res = await base.proc.run(bin, args, opts);
    if (args?.includes('commit')) { lost = true; return fail('waktu habis'); }
    return res;
  } } };
  const jobs = (await planCommits(platform, [ref(a)])).map(plan => commitJob(plan));
  await runCommitJobs(platform, jobs);
  expect(jobs[0]?.status).toBe('failed');
  await runCommitJobs(base, jobs);
  expect(jobs[0]?.status).toBe('done');
  expect(await commits(a)).toBe(2);
}));

test('commits only what was reviewed, honours staged files, and creates a branch only when asked', () => inTemp(async raw => {
  const a = await repoWithRemote(await realpath(raw), 'a');
  await git(a, 'checkout', '-q', '--detach');
  await writeFile(`${a}/staged.txt`, '1\n');
  await git(a, 'add', 'staged.txt');
  await writeFile(`${a}/other.txt`, '2\n');
  const [plan] = await planCommits(base, [ref(a)]);
  expect([plan?.stagedOnly, plan?.branch, plan?.files.map(file => file.path)]).toEqual([true, null, ['staged.txt']]);
  await git(a, 'add', 'other.txt');
  const stale = commitJob(plan!);
  await runCommitJobs(base, [stale]);
  expect(stale.error).toContain('berubah sejak ditinjau');
  await git(a, 'restore', '--staged', 'other.txt');

  const busy = commitJob(plan!, { newBranch: 'fitur' });
  await runCommitJobs(base, [busy], () => ['Chat lain']);
  expect(busy.error).toContain('Chat lain');
  await runCommitJobs(base, [busy]);
  expect(busy.status).toBe('done');
  expect(await git(a, 'branch', '--show-current')).toBe('fitur');
  expect(await git(a, 'status', '--porcelain')).toBe('?? other.txt');
}));

test('pull requests open once per repo and retries do not duplicate them', () => inTemp(async raw => {
  const root = await realpath(raw);
  const a = await repoWithRemote(root, 'a');
  const b = await repoWithRemote(root, 'b');
  const open = new Map<string, string>();
  const created: string[] = [];
  let loseB = true;
  const platform: Platform = { ...base, proc: { ...base.proc, run: async (bin, args, opts) => {
    if (bin !== '/usr/bin/env') return base.proc.run(bin, args, opts);
    const cwd = String(opts?.cwd);
    if (args?.includes('view')) {
      if (loseB && created.includes(b)) return fail('error connecting');
      const url = open.get(cwd);
      return url ? ok(JSON.stringify({ number: 1, title: 'x', url, state: 'OPEN' })) : fail('no pull requests found for branch');
    }
    created.push(cwd);
    open.set(cwd, `https://github.com/o/${cwd.slice(-1)}/pull/1`);
    return cwd === b ? fail('timeout') : ok(open.get(cwd)!);
  } } };
  for (const dir of [a, b]) {
    await git(dir, 'checkout', '-q', '-b', 'fitur');
    await writeFile(`${dir}/a.txt`, 'baru\n');
    await git(dir, 'commit', '-q', '-am', 'fitur baru');
  }
  const plans = await planPullRequests(platform, [ref(a), ref(b)]);
  expect(plans.map(plan => [plan.base, plan.title, plan.files, plan.blocked])).toEqual(
    [['main', 'fitur baru', ['a.txt'], null], ['main', 'fitur baru', ['a.txt'], null]]);
  const jobs = plans.map(plan => prJob(plan));
  await runPullRequestJobs(platform, jobs);
  expect(jobs.map(job => job.status)).toEqual(['done', 'failed']);
  loseB = false;
  await runPullRequestJobs(platform, jobs);
  expect(jobs.map(job => job.url)).toEqual(['https://github.com/o/a/pull/1', 'https://github.com/o/b/pull/1']);
  expect(created).toEqual([a, b]);
}));

test('branch actions target one repo and refuse unsafe states', () => inTemp(async raw => {
  const root = await realpath(raw);
  const a = await repoWithRemote(root, 'a');
  await git(a, 'branch', 'dev');
  await expect(switchBranch(base, a, 'dev', ['Chat lain'])).rejects.toThrow('Chat lain');
  await writeFile(`${a}/a.txt`, 'baru\n');
  await expect(switchBranch(base, a, 'dev')).rejects.toThrow('belum di-commit');
  await git(a, 'commit', '-q', '-am', 'maju');
  expect(await repoOverview(base, a)).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0, changedFiles: 0 });
  await pushBranch(base, a);

  // A branch tracking origin/main is pushed under its own name.
  await git(a, 'checkout', '-q', '-b', 'topik', '--track', 'origin/main');
  await git(a, 'commit', '-q', '--allow-empty', '-m', 'topik');
  const main = await git(a, 'rev-parse', 'origin/main');
  await pushBranch(base, a);
  await fetchRemote(base, a);
  expect(await git(a, 'rev-parse', 'origin/main')).toBe(main);
  expect((await repoOverview(base, a))?.upstream).toBe('origin/topik');

  // Diverged history is reported, never merged.
  await git(a, 'commit', '-q', '--amend', '--allow-empty', '-m', 'lain');
  await expect(pullFastForward(base, a)).rejects.toThrow();
  await expect(pushBranch(base, a)).rejects.toThrow();
  await git(a, 'checkout', '-q', '--detach');
  await expect(pushBranch(base, a)).rejects.toThrow('HEAD terlepas');
  expect(await repoOverview(base, '/usr/share')).toBeNull();
}));
