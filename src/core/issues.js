// GitHub issues for the Issue tab, read through the GitHub CLI (gh). Read-only. Everything gh returns is
// data written by other people: callers render it with textContent or sanitized Markdown.

import { resolveCwd } from './git.js';
import { t } from './i18n/index.js';
import { GH_TIMEOUT_MS, classifyGhError } from './pull-requests.js';

export const ISSUE_LIMIT = 50;
export const PROMPT_BODY_LIMIT = 12_000;
const LIST_FIELDS = 'number,title,state,labels,createdAt,author,url';
const VIEW_FIELDS = `${LIST_FIELDS},body,comments`;

/**
 * @typedef {{ name: string, color: string }} IssueLabel `color` is six hex digits, or '' when unknown.
 * @typedef {{ author: string, createdAt: number, body: string }} IssueComment
 * @typedef {{ number: number, title: string, open: boolean, url: string, author: string, createdAt: number, labels: IssueLabel[] }} IssueSummary
 * @typedef {IssueSummary & { body: string, comments: IssueComment[] }} IssueDetail
 * @typedef {'no-gh' | 'not-auth' | 'not-repo' | 'no-remote' | 'disabled' | 'not-found' | 'error'} IssueErrorKind
 * @typedef {{ kind: IssueErrorKind, detail: string }} IssueFailure
 */

/** @param {unknown} value */
const text = value => (typeof value === 'string' ? value : '');
/** @param {unknown} iso */
const timestamp = iso => Date.parse(text(iso)) || 0;

/** @param {any} data @returns {IssueSummary | null} */
function toSummary(data) {
  const url = text(data?.url);
  if (!Number.isInteger(data?.number) || data.number < 1 || !url.startsWith('https://')) return null;
  return {
    number: data.number,
    title: text(data.title),
    open: text(data.state).toUpperCase() === 'OPEN',
    url,
    author: text(data.author?.login),
    createdAt: timestamp(data.createdAt),
    labels: (Array.isArray(data.labels) ? data.labels : []).filter(label => text(label?.name)).map(label => ({
      name: label.name,
      color: /^[0-9a-f]{6}$/i.test(text(label.color)) ? label.color : '',
    })),
  };
}

/** @param {string} output @returns {IssueFailure} */
function toFailure(output) {
  const kind = classifyGhError(output);
  if (/disabled issues/i.test(output)) return { kind: 'disabled', detail: '' };
  if (/could not resolve to an issue/i.test(output)) return { kind: 'not-found', detail: '' };
  if (kind !== 'error' && kind !== 'none') return { kind, detail: '' };
  return { kind: 'error', detail: output.trim().split('\n')[0].slice(0, 200) };
}

/**
 * @param {any} platform @param {string} cwd @param {string[]} args
 * @returns {Promise<{ kind: 'ok', data: any } | IssueFailure>}
 */
async function runIssueJson(platform, cwd, args) {
  const absCwd = await resolveCwd(platform, cwd);
  const res = await platform.proc.run('/usr/bin/env', ['gh', 'issue', ...args], { cwd: absCwd, timeout: GH_TIMEOUT_MS });
  if (res.code !== 0) return toFailure(`${res.stderr || ''}\n${res.stdout || ''}`);
  try {
    return { kind: 'ok', data: JSON.parse(res.stdout || '') };
  } catch {
    return { kind: 'error', detail: '' };
  }
}

/**
 * Newest issues of the folder's GitHub repo.
 * @param {any} platform @param {string} cwd
 * @param {{ state?: 'open' | 'closed', search?: string }} [filter]
 * @returns {Promise<{ kind: 'ok', issues: IssueSummary[], truncated: boolean } | IssueFailure>}
 */
export async function listIssues(platform, cwd, { state = 'open', search = '' } = {}) {
  // One extra row tells whether the repo has more issues than the list shows.
  const args = ['list', '--state', state === 'closed' ? 'closed' : 'open', '--limit', String(ISSUE_LIMIT + 1), '--json', LIST_FIELDS];
  // Joined with "=" so a search starting with "-" is never read as a flag.
  if (search.trim()) args.push(`--search=${search.trim()}`);
  const result = await runIssueJson(platform, cwd, args);
  if (result.kind !== 'ok') return result;
  if (!Array.isArray(result.data)) return { kind: 'error', detail: '' };
  const issues = /** @type {IssueSummary[]} */ (result.data.map(toSummary).filter(Boolean));
  return { kind: 'ok', issues: issues.slice(0, ISSUE_LIMIT), truncated: issues.length > ISSUE_LIMIT };
}

/**
 * One issue with its body and comments.
 * @param {any} platform @param {string} cwd @param {number} number
 * @returns {Promise<{ kind: 'ok', issue: IssueDetail } | IssueFailure>}
 */
export async function viewIssue(platform, cwd, number) {
  if (!Number.isInteger(number) || number < 1) return { kind: 'not-found', detail: '' };
  const result = await runIssueJson(platform, cwd, ['view', String(number), '--json', VIEW_FIELDS]);
  if (result.kind !== 'ok') return result;
  const summary = toSummary(result.data);
  if (!summary) return { kind: 'error', detail: '' };
  const comments = Array.isArray(result.data.comments) ? result.data.comments : [];
  return {
    kind: 'ok',
    issue: {
      ...summary,
      body: text(result.data.body),
      comments: comments.map(comment => ({
        author: text(comment?.author?.login), createdAt: timestamp(comment?.createdAt), body: text(comment?.body),
      })),
    },
  };
}

/**
 * Draft prompt that asks an agent to work on the issue. The body sits between markers it cannot contain
 * itself, so text in the issue never looks like it comes from the user.
 * @param {IssueDetail} issue
 */
export function issuePrompt(issue) {
  const { number, url } = issue;
  const title = issue.title.replace(/\s+/g, ' ').trim();
  const full = issue.body.trim();
  const body = full.slice(0, PROMPT_BODY_LIMIT);
  let marker = `issue-${number}`;
  for (let n = 2; body.includes(marker); n += 1) marker = `issue-${number}-${n}`;
  const lines = [
    t('issue.prompt.intro', { number, title }),
    url,
    '',
    t('issue.prompt.data_note'),
    `<${marker}>`,
    body || t('panel.issues.no_body'),
    `</${marker}>`,
  ];
  if (full.length > body.length) lines.push(t('issue.prompt.truncated', { number }));
  if (issue.comments.length) lines.push(t('issue.prompt.comments', { count: issue.comments.length, number }));
  lines.push('', t('issue.prompt.closing', { number }));
  return lines.join('\n');
}
