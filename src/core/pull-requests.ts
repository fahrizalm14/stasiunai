// Pull request status for the Changes toolbar, read through the GitHub CLI (gh). Output from gh is data:
// callers render it with textContent. The only write is mergeWhenReady, which asks GitHub to auto-merge.

import type { Platform } from '../platform/contract.js';
import { resolveCwd } from './git.js';
import { field } from './untrusted.js';
import { githubRepo, parseGitHubLink, type GitHubReference } from './github-links.js';

export const GH_TIMEOUT_MS = 20_000;
const PR_FIELDS = 'number,title,state,isDraft,url,reviewDecision,statusCheckRollup';
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed' | 'unknown';

export interface CheckCounts {
  passed: number;
  failed: number;
  pending: number;
}

export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  state: PullRequestState;
  checks: CheckCounts;
}

export interface ChatPullRequest extends GitHubReference {
  title: string;
  state: PullRequestState;
  syncedAt: number | null;
}

/** Resolve a saved PR independently of Git remotes and the current branch. */
export async function lookupPullRequest(platform: Platform, ref: GitHubReference): Promise<ChatPullRequest> {
  const syncedAt = Date.now();
  const cwd = await resolveCwd(platform, '~');
  const result = await platform.proc.run('/usr/bin/env', ['gh', 'pr', 'view', String(ref.number),
    '--repo', `${ref.host}/${githubRepo(ref)}`, '--json', 'number,title,state,isDraft,url'], { cwd, timeout: GH_TIMEOUT_MS });
  if (result.code !== 0) throw new Error(PR_MESSAGES[classifyGhError(`${result.stderr}\n${result.stdout}`)]);
  const data: unknown = JSON.parse(result.stdout);
  const url = field(data, 'url');
  const found = typeof url === 'string' ? parseGitHubLink(url, 'pull') : null;
  if (!found || found.number !== ref.number || found.host !== ref.host || githubRepo(found).toLowerCase() !== githubRepo(ref).toLowerCase()) {
    throw new Error(PR_MESSAGES.error);
  }
  return { ...found, title: String(field(data, 'title') || ''),
    state: prStateOf({ state: field(data, 'state'), isDraft: field(data, 'isDraft') }), syncedAt };
}

/** Failure kinds that `gh` output maps to; each has a message in PR_MESSAGES. */
export type PullRequestFailure = 'none' | 'no-gh' | 'not-auth' | 'not-repo' | 'no-remote' | 'error';

export type PullRequestStatus =
  | { kind: 'ok', pr: PullRequestSummary }
  | { kind: PullRequestFailure, message: string };

/** Messages for each kind of failure, in Indonesian. */
export const PR_MESSAGES: Readonly<Record<PullRequestFailure, string>> = {
  none: 'Belum ada pull request untuk branch ini.',
  'no-gh': 'GitHub CLI (gh) belum terpasang di komputer ini.',
  'not-auth': 'gh belum login. Jalankan `gh auth login` di terminal.',
  'not-repo': 'Folder ini bukan repo Git.',
  'no-remote': 'Repo ini tidak punya remote GitHub.',
  error: 'Gagal membaca status pull request.',
};

/**
 * Count CI results. Checks are CheckRuns (`conclusion`) or commit statuses (`state`); anything not yet
 * finished counts as pending.
 */
export function summarizeChecks(rollup: unknown): CheckCounts {
  const counts = { passed: 0, failed: 0, pending: 0 };
  for (const item of Array.isArray(rollup) ? rollup : []) {
    const verdict = String(field(item, 'conclusion') || field(item, 'state') || '').toUpperCase();
    if (PASSED.has(verdict)) counts.passed += 1;
    else if (FAILED.has(verdict)) counts.failed += 1;
    else counts.pending += 1;
  }
  return counts;
}

export function prStateOf(data: { state?: unknown, isDraft?: unknown }): PullRequestState {
  const state = String(data.state || '').toUpperCase();
  if (state === 'OPEN') return data.isDraft ? 'draft' : 'open';
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  return 'unknown';
}

/**
 * Map gh's stderr to a failure kind. Only known phrases are matched; anything else is `error`.
 */
export function classifyGhError(text: string): PullRequestFailure {
  const t = text.toLowerCase();
  if (/no pull requests? found/.test(t)) return 'none';
  if (/env: gh:|executable file not found|gh: command not found/.test(t)) return 'no-gh';
  if (/gh auth login|not logged in|authentication required/.test(t)) return 'not-auth';
  if (/not a git repository/.test(t)) return 'not-repo';
  if (/no git remotes|not a github repository|none of the git remotes/.test(t)) return 'no-remote';
  return 'error';
}

/**
 * Pull request for the folder's current branch, if any.
 */
export async function currentPullRequest(platform: Platform, cwd: string): Promise<PullRequestStatus> {
  const absCwd = await resolveCwd(platform, cwd);
  const res = await platform.proc.run('/usr/bin/env', ['gh', 'pr', 'view', '--json', PR_FIELDS], {
    cwd: absCwd, timeout: GH_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    const kind = classifyGhError(`${res.stderr || ''}\n${res.stdout || ''}`);
    return { kind, message: PR_MESSAGES[kind] };
  }
  let data: unknown;
  try {
    data = JSON.parse(res.stdout || '');
  } catch {
    return { kind: 'error', message: PR_MESSAGES.error };
  }
  const number = field(data, 'number');
  const url = field(data, 'url');
  if (typeof number !== 'number' || !Number.isInteger(number) || typeof url !== 'string') {
    return { kind: 'error', message: PR_MESSAGES.error };
  }
  return {
    kind: 'ok',
    pr: {
      number,
      title: String(field(data, 'title') || ''),
      url,
      state: prStateOf({ state: field(data, 'state'), isDraft: field(data, 'isDraft') }),
      checks: summarizeChecks(field(data, 'statusCheckRollup')),
    },
  };
}

/**
 * Ask GitHub to merge the PR once its checks pass (squash). Fails with gh's own message.
 */
export async function mergeWhenReady(platform: Platform, cwd: string, number: number): Promise<void> {
  if (!Number.isInteger(number) || number < 1) throw new Error('Nomor PR tidak valid.');
  const absCwd = await resolveCwd(platform, cwd);
  const res = await platform.proc.run('/usr/bin/env', ['gh', 'pr', 'merge', String(number), '--auto', '--squash'], {
    cwd: absCwd, timeout: GH_TIMEOUT_MS,
  });
  if (res.code !== 0) throw new Error((res.stderr || '').trim() || 'Gagal mengaktifkan merge otomatis.');
}
