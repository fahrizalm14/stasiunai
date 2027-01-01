// Commit and pull request runs across several repositories. Every repo is planned first so the user can
// review it, then run on its own: a failure never undoes a repo that already succeeded, and a retry checks
// whether the earlier attempt went through before doing anything again.

import type { Platform } from '../platform/contract.js';
import { commitIndex, indexEntries, runGit, status, updateIndex, type GitStatusEntry } from './git.js';
import { assertCheckoutFree, hasOriginRemote, headCommit } from './git-branches.js';
import { currentPullRequest } from './pull-requests.js';
import { createBranch, createPullRequest, currentBranch, defaultBaseBranch } from './worktree-return.js';

export interface RepoRef {
  id: string;
  name: string;
  path: string;
}

interface RepoPlan {
  repo: RepoRef;
  /** Git toplevel all commands run in. */
  root: string;
  branch: string | null;
  head: string | null;
  /** Why this repo cannot take part, shown in the review. */
  blocked: string | null;
}

export interface CommitPlan extends RepoPlan {
  /** When files are already staged only those are committed, otherwise every change is. */
  stagedOnly: boolean;
  files: GitStatusEntry[];
}

export interface PullRequestPlan extends RepoPlan {
  base: string;
  title: string;
  /** Files that differ from the remote base branch; null when that branch is not known locally. */
  files: string[] | null;
  existingUrl: string | null;
}

export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

interface JobBase {
  /** Branch to create first; only ever set by an explicit choice in the review. */
  newBranch: string | null;
  status: JobStatus;
  error: string | null;
}

export interface CommitJob extends JobBase {
  plan: CommitPlan;
  message: string;
  commit: string | null;
  attempt: { head: string | null; tree: string } | null;
}

export interface PullRequestJob extends JobBase {
  plan: PullRequestPlan;
  title: string;
  body: string;
  base: string;
  url: string | null;
  branch: string | null;
}

/** Titles of other chats currently running in a checkout. */
export type CheckoutUsers = (root: string) => readonly string[];

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function pathKey(files: GitStatusEntry[]): string {
  return [...new Set(files.flatMap(file => (file.origPath ? [file.origPath, file.path] : [file.path])))].sort().join('\0');
}

/** Folders sharing one checkout become a single entry, so a repo is never committed twice. */
async function uniqueRepos<T extends RepoPlan>(
  repos: readonly RepoRef[], plan: (repo: RepoRef) => Promise<T | null>,
): Promise<T[]> {
  const byRoot = new Map<string, T>();
  for (const found of await Promise.all(repos.map(plan))) {
    if (!found) continue;
    const existing = byRoot.get(found.root);
    if (existing) existing.repo = { ...existing.repo, name: `${existing.repo.name}, ${found.repo.name}` };
    else byRoot.set(found.root, found);
  }
  return [...byRoot.values()];
}

/** Read what a commit would contain in each repo. Folders outside Git are left out. */
export function planCommits(platform: Platform, repos: readonly RepoRef[]): Promise<CommitPlan[]> {
  return uniqueRepos(repos, async repo => {
    const state = await status(platform, repo.path, { wholeRepo: true });
    if (!state.repo) return null;
    const staged = indexEntries(state.files, 'staged');
    const conflicted = state.files.some(file => CONFLICT_CODES.has(`${file.x}${file.y}`));
    return {
      repo, root: state.root,
      branch: await currentBranch(platform, state.root),
      head: await headCommit(platform, state.root),
      stagedOnly: staged.length > 0,
      files: staged.length ? staged : state.files,
      blocked: conflicted ? 'Selesaikan konflik merge di repo ini dulu.' : null,
    };
  });
}

/** Read what a pull request would contain in each repo, including one that is already open. */
export function planPullRequests(platform: Platform, repos: readonly RepoRef[]): Promise<PullRequestPlan[]> {
  return uniqueRepos(repos, async repo => {
    const state = await status(platform, repo.path, { wholeRepo: true });
    if (!state.repo) return null;
    const { root } = state;
    const [branch, head, base, hasOrigin, subject] = await Promise.all([
      currentBranch(platform, root), headCommit(platform, root), defaultBaseBranch(platform, root),
      hasOriginRemote(platform, root), runGit(platform, root, ['log', '-1', '--format=%s']),
    ]);
    const diff = head ? await runGit(platform, root, ['diff', '--name-only', '-z', `refs/remotes/origin/${base}...HEAD`, '--']) : null;
    const files = diff?.code === 0 ? diff.stdout.split('\0').filter(Boolean) : null;
    const plan: PullRequestPlan = {
      repo, root, branch, head, base, files, existingUrl: null, blocked: null,
      title: subject.code === 0 ? subject.stdout.trim() : '',
    };
    if (!head) plan.blocked = 'Repo ini belum punya commit.';
    else if (!hasOrigin) plan.blocked = 'Remote origin belum diatur.';
    else if (state.files.length) plan.blocked = `Masih ada ${state.files.length} file yang belum di-commit.`;
    else if (files && !files.length) plan.blocked = `Belum ada perubahan dibanding ${base}.`;
    if (!hasOrigin || !branch || branch === base) return plan;
    const current = await currentPullRequest(platform, root);
    if (current.kind === 'ok' && (current.pr.state === 'open' || current.pr.state === 'draft')) {
      plan.existingUrl = current.pr.url;
    } else if (current.kind !== 'ok' && current.kind !== 'none') {
      plan.blocked ??= current.message;
    }
    return plan;
  });
}

/** Remember a branch that now exists, so a retry with other input does not try to create it again. */
function adoptBranch(job: CommitJob | PullRequestJob, branch: string): string {
  job.plan.branch = branch;
  job.newBranch = null;
  return branch;
}

async function prepareBranch(platform: Platform, job: CommitJob | PullRequestJob, users: CheckoutUsers): Promise<string | null> {
  const branch = await currentBranch(platform, job.plan.root);
  if (job.newBranch && branch === job.newBranch) return adoptBranch(job, branch);
  if (branch !== job.plan.branch) throw new Error('Branch repo berubah sejak ditinjau. Tutup lalu tinjau ulang.');
  if (!job.newBranch) return branch;
  if (await headCommit(platform, job.plan.root) !== job.plan.head) throw new Error('Repo berubah sejak ditinjau. Tutup lalu tinjau ulang.');
  assertCheckoutFree(users(job.plan.root));
  return adoptBranch(job, (await createBranch(platform, job.plan.root, job.newBranch)).branch);
}

/** The commit made by an earlier attempt whose result was lost, for example to a timeout. */
async function finishedCommit(platform: Platform, job: CommitJob): Promise<string | null> {
  if (!job.attempt) return null;
  const { root } = job.plan;
  const head = await headCommit(platform, root);
  if (!head || head === job.attempt.head) return null;
  const [tree, parent] = await Promise.all([
    runGit(platform, root, ['rev-parse', '--verify', 'HEAD^{tree}']),
    runGit(platform, root, ['rev-parse', '--verify', '--quiet', 'HEAD^']),
  ]);
  const parentHash = parent.code === 0 ? parent.stdout.trim() : null;
  return tree.stdout.trim() === job.attempt.tree && parentHash === job.attempt.head ? head : null;
}

async function runCommit(platform: Platform, job: CommitJob, users: CheckoutUsers): Promise<void> {
  const { plan } = job;
  job.commit = await finishedCommit(platform, job);
  if (job.commit) return;
  await prepareBranch(platform, job, users);
  const head = await headCommit(platform, plan.root);
  const state = await status(platform, plan.root, { wholeRepo: true });
  const files = !state.repo ? [] : plan.stagedOnly ? indexEntries(state.files, 'staged') : state.files;
  if (head !== plan.head || pathKey(files) !== pathKey(plan.files)) {
    throw new Error('Isi repo berubah sejak ditinjau. Tutup lalu tinjau ulang.');
  }
  if (!plan.stagedOnly) await updateIndex(platform, plan.root, indexEntries(files, 'unstaged'), 'stage');
  const tree = await runGit(platform, plan.root, ['write-tree']);
  if (tree.code !== 0) throw new Error('Gagal menyiapkan commit.');
  job.attempt = { head, tree: tree.stdout.trim() };
  try {
    await commitIndex(platform, plan.root, job.message);
  } catch (error) {
    job.commit = await finishedCommit(platform, job);
    if (!job.commit) throw error;
    return;
  }
  job.commit = await headCommit(platform, plan.root);
}

async function openPullRequestUrl(platform: Platform, root: string): Promise<string | null> {
  const current = await currentPullRequest(platform, root);
  if (current.kind === 'ok') return current.pr.state === 'open' || current.pr.state === 'draft' ? current.pr.url : null;
  if (current.kind === 'none') return null;
  // Without a reliable answer a second PR could be created, so stop here.
  throw new Error(current.message);
}

async function runPullRequest(platform: Platform, job: PullRequestJob, users: CheckoutUsers): Promise<void> {
  const { root } = job.plan;
  const branch = await prepareBranch(platform, job, users);
  if (!branch) throw new Error('Buat branch terlebih dahulu sebelum membuat PR.');
  const base = job.base.trim();
  if (branch === base) throw new Error('Branch PR sama dengan branch tujuan. Buat branch baru dulu.');
  job.branch = branch;
  job.url = await openPullRequestUrl(platform, root);
  if (job.url) return;
  if (await headCommit(platform, root) !== job.plan.head) throw new Error('Repo berubah sejak ditinjau. Tutup lalu tinjau ulang.');
  try {
    job.url = (await createPullRequest(platform, { cwd: root, title: job.title, body: job.body, base })).url;
  } catch (error) {
    job.url = await openPullRequestUrl(platform, root).catch(() => null);
    if (!job.url) throw error;
  }
}

async function runJobs<T extends JobBase>(jobs: readonly T[], run: (job: T) => Promise<void>, onProgress: () => void): Promise<void> {
  for (const job of jobs) {
    if (job.status === 'done') continue;
    job.status = 'running';
    job.error = null;
    onProgress();
    try {
      await run(job);
      job.status = 'done';
    } catch (error) {
      job.status = 'failed';
      job.error = errorText(error);
    }
    onProgress();
  }
}

/** Run every job that has not succeeded yet, one commit per repo. Calling it again retries the failed ones. */
export function runCommitJobs(
  platform: Platform, jobs: readonly CommitJob[], users: CheckoutUsers = () => [], onProgress: () => void = () => {},
): Promise<void> {
  return runJobs(jobs, job => runCommit(platform, job, users), onProgress);
}

/** Run every job that has not succeeded yet, one pull request per repo. */
export function runPullRequestJobs(
  platform: Platform, jobs: readonly PullRequestJob[], users: CheckoutUsers = () => [], onProgress: () => void = () => {},
): Promise<void> {
  return runJobs(jobs, job => runPullRequest(platform, job, users), onProgress);
}
