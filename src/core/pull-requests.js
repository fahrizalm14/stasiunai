// Pull request status for the Changes toolbar, read through the GitHub CLI (gh). Output from gh is data:
// callers render it with textContent. The only write is mergeWhenReady, which asks GitHub to auto-merge.

import { resolveCwd } from './git.js';

export const GH_TIMEOUT_MS = 20_000;
const PR_FIELDS = 'number,title,state,isDraft,url,reviewDecision,statusCheckRollup';
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

/** Messages for each kind of failure, in Indonesian. */
export const PR_MESSAGES = {
  none: 'Belum ada pull request untuk branch ini.',
  'no-gh': 'GitHub CLI (gh) belum terpasang di komputer ini.',
  'not-auth': 'gh belum login. Jalankan `gh auth login` di terminal.',
  'not-repo': 'Folder ini bukan repo Git.',
  'no-remote': 'Repo ini tidak punya remote GitHub.',
  error: 'Gagal membaca status pull request.',
};

/**
 * @typedef {'open' | 'draft' | 'merged' | 'closed' | 'unknown'} PullRequestState
 * @typedef {{ passed: number, failed: number, pending: number }} CheckCounts
 * @typedef {{ number: number, title: string, url: string, state: PullRequestState, checks: CheckCounts }} PullRequestSummary
 * @typedef {{ kind: 'ok', pr: PullRequestSummary } | { kind: 'none' | 'no-gh' | 'not-auth' | 'not-repo' | 'no-remote' | 'error', message: string }} PullRequestStatus
 */

/**
 * Count CI results. Checks are CheckRuns (`conclusion`) or commit statuses (`state`); anything not yet
 * finished counts as pending.
 * @param {unknown} rollup
 * @returns {CheckCounts}
 */
export function summarizeChecks(rollup) {
  const counts = { passed: 0, failed: 0, pending: 0 };
  for (const item of Array.isArray(rollup) ? rollup : []) {
    const verdict = String(item?.conclusion || item?.state || '').toUpperCase();
    if (PASSED.has(verdict)) counts.passed += 1;
    else if (FAILED.has(verdict)) counts.failed += 1;
    else counts.pending += 1;
  }
  return counts;
}

/** @param {{ state?: string, isDraft?: boolean }} data @returns {PullRequestState} */
export function prStateOf(data) {
  const state = String(data?.state || '').toUpperCase();
  if (state === 'OPEN') return data.isDraft ? 'draft' : 'open';
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  return 'unknown';
}

/**
 * Map gh's stderr to a failure kind. Only known phrases are matched; anything else is `error`.
 * @param {string} text
 * @returns {keyof typeof PR_MESSAGES}
 */
export function classifyGhError(text) {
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
 * @param {any} platform @param {string} cwd
 * @returns {Promise<PullRequestStatus>}
 */
export async function currentPullRequest(platform, cwd) {
  const absCwd = await resolveCwd(platform, cwd);
  const res = await platform.proc.run('/usr/bin/env', ['gh', 'pr', 'view', '--json', PR_FIELDS], {
    cwd: absCwd, timeout: GH_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    const kind = classifyGhError(`${res.stderr || ''}\n${res.stdout || ''}`);
    return { kind, message: PR_MESSAGES[kind] };
  }
  let data;
  try {
    data = JSON.parse(res.stdout || '');
  } catch {
    return { kind: 'error', message: PR_MESSAGES.error };
  }
  if (!Number.isInteger(data?.number) || typeof data?.url !== 'string') {
    return { kind: 'error', message: PR_MESSAGES.error };
  }
  return {
    kind: 'ok',
    pr: {
      number: data.number,
      title: String(data.title || ''),
      url: data.url,
      state: prStateOf(data),
      checks: summarizeChecks(data.statusCheckRollup),
    },
  };
}

/**
 * Ask GitHub to merge the PR once its checks pass (squash). Fails with gh's own message.
 * @param {any} platform @param {string} cwd @param {number} number
 */
export async function mergeWhenReady(platform, cwd, number) {
  if (!Number.isInteger(number) || number < 1) throw new Error('Nomor PR tidak valid.');
  const absCwd = await resolveCwd(platform, cwd);
  const res = await platform.proc.run('/usr/bin/env', ['gh', 'pr', 'merge', String(number), '--auto', '--squash'], {
    cwd: absCwd, timeout: GH_TIMEOUT_MS,
  });
  if (res.code !== 0) throw new Error((res.stderr || '').trim() || 'Gagal mengaktifkan merge otomatis.');
}
