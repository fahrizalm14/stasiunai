// GitHub issues for the Issue tab, read through the GitHub CLI (gh). Read-only. Everything gh returns is
// data written by other people: callers render it with textContent or sanitized Markdown.

import type { Platform } from '../platform/contract.js';
import { resolveCwd } from './git.js';
import { t } from './i18n/index.js';
import { GH_TIMEOUT_MS, classifyGhError } from './pull-requests.js';
import { githubRepo, type GitHubReference } from './github-links.js';

export const ISSUE_LIMIT = 50;
export const PROMPT_BODY_LIMIT = 12_000;
const LIST_FIELDS = 'number,title,state,labels,createdAt,author,url';
const VIEW_FIELDS = `${LIST_FIELDS},body,comments`;

/** `color` is six hex digits, or '' when unknown. */
export interface IssueLabel {
  name: string;
  color: string;
}

export interface IssueComment {
  author: string;
  createdAt: number;
  body: string;
}

export interface IssueSummary {
  number: number;
  title: string;
  open: boolean;
  url: string;
  author: string;
  createdAt: number;
  labels: IssueLabel[];
}

export interface IssueDetail extends IssueSummary {
  body: string;
  comments: IssueComment[];
}

export type IssueErrorKind = 'no-gh' | 'not-auth' | 'not-repo' | 'no-remote' | 'disabled' | 'not-found' | 'error';

export interface IssueFailure {
  kind: IssueErrorKind;
  detail: string;
}

type IssueJsonResult = { kind: 'ok'; data: unknown } | IssueFailure;

type JsonRecord = Record<string, unknown>;

const asRecord = (value: unknown): JsonRecord | null => (typeof value === 'object' && value !== null ? value as JsonRecord : null);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const timestamp = (iso: unknown): number => Date.parse(text(iso)) || 0;

function toSummary(value: unknown): IssueSummary | null {
  const data = asRecord(value);
  const url = text(data?.url);
  const number = data?.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || !url.startsWith('https://')) return null;
  const labels = Array.isArray(data?.labels) ? data.labels : [];
  return {
    number,
    title: text(data?.title),
    open: text(data?.state).toUpperCase() === 'OPEN',
    url,
    author: text(asRecord(data?.author)?.login),
    createdAt: timestamp(data?.createdAt),
    labels: labels.flatMap((label): IssueLabel[] => {
      const item = asRecord(label);
      const name = text(item?.name);
      if (!name) return [];
      const color = text(item?.color);
      return [{ name, color: /^[0-9a-f]{6}$/i.test(color) ? color : '' }];
    }),
  };
}

function toFailure(output: string): IssueFailure {
  const kind = classifyGhError(output);
  if (/disabled issues/i.test(output)) return { kind: 'disabled', detail: '' };
  if (/could not resolve to an issue/i.test(output)) return { kind: 'not-found', detail: '' };
  if (kind !== 'error' && kind !== 'none') return { kind, detail: '' };
  return { kind: 'error', detail: output.trim().split('\n')[0].slice(0, 200) };
}

async function runIssueJson(platform: Platform, cwd: string, args: string[]): Promise<IssueJsonResult> {
  const absCwd = await resolveCwd(platform, cwd);
  const res = await platform.proc.run('/usr/bin/env', ['gh', 'issue', ...args], { cwd: absCwd, timeout: GH_TIMEOUT_MS });
  if (res.code !== 0) return toFailure(`${res.stderr || ''}\n${res.stdout || ''}`);
  try {
    return { kind: 'ok', data: JSON.parse(res.stdout || '') };
  } catch {
    return { kind: 'error', detail: '' };
  }
}

/** Newest issues of the folder's GitHub repo. */
export async function listIssues(
  platform: Platform,
  cwd: string,
  { state = 'open', search = '' }: { state?: 'open' | 'closed'; search?: string } = {},
): Promise<({ kind: 'ok'; issues: IssueSummary[]; truncated: boolean }) | IssueFailure> {
  // One extra row tells whether the repo has more issues than the list shows.
  const args = ['list', '--state', state === 'closed' ? 'closed' : 'open', '--limit', String(ISSUE_LIMIT + 1), '--json', LIST_FIELDS];
  // Joined with "=" so a search starting with "-" is never read as a flag.
  if (search.trim()) args.push(`--search=${search.trim()}`);
  const result = await runIssueJson(platform, cwd, args);
  if (result.kind !== 'ok') return result;
  if (!Array.isArray(result.data)) return { kind: 'error', detail: '' };
  const issues = result.data.map(toSummary).filter((issue): issue is IssueSummary => issue !== null);
  return { kind: 'ok', issues: issues.slice(0, ISSUE_LIMIT), truncated: issues.length > ISSUE_LIMIT };
}

/** One issue with its body and comments. */
export async function viewIssue(
  platform: Platform,
  cwd: string,
  number: number,
  reference?: GitHubReference,
): Promise<({ kind: 'ok'; issue: IssueDetail }) | IssueFailure> {
  if (!Number.isInteger(number) || number < 1) return { kind: 'not-found', detail: '' };
  const args = ['view', String(number), '--json', VIEW_FIELDS];
  if (reference) args.push('--repo', githubRepo(reference));
  const result = await runIssueJson(platform, reference ? '~' : cwd, args);
  if (result.kind !== 'ok') return result;
  const summary = toSummary(result.data);
  if (!summary) return { kind: 'error', detail: '' };
  const data = asRecord(result.data);
  const comments = Array.isArray(data?.comments) ? data.comments : [];
  return {
    kind: 'ok',
    issue: {
      ...summary,
      body: text(data?.body),
      comments: comments.map((comment): IssueComment => {
        const item = asRecord(comment);
        return { author: text(asRecord(item?.author)?.login), createdAt: timestamp(item?.createdAt), body: text(item?.body) };
      }),
    },
  };
}

/**
 * Draft prompt that asks an agent to work on the issue. The body sits between markers it cannot contain
 * itself, so text in the issue never looks like it comes from the user.
 */
export function issuePrompt(issue: IssueDetail): string {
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
