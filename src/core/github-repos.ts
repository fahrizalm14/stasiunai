// GitHub repository listing and auth status checks via local GitHub CLI (gh).
// Output from gh is untrusted data; callers render with textContent and validate URLs before cloning.

import type { Platform } from '../platform/contract.js';
import { resolveCwd } from './git.js';
import { GH_TIMEOUT_MS, classifyGhError } from './pull-requests.js';
import { validateCloneUrl } from './repo-clone.js';
import { isRecord } from './untrusted.js';

export const GITHUB_REPO_LIMIT = 50;
const MAX_GITHUB_REPO_LIMIT = 100;
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_FULL_NAME_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export type GhCloneProtocol = 'https' | 'ssh';

export interface GitHubRepoItem {
  nameWithOwner: string;
  url: string;
  sshUrl: string;
  isPrivate: boolean;
}

export type GhAuthState =
  | { state: 'ready'; protocol: GhCloneProtocol; owners: string[] }
  | { state: 'no-gh' | 'not-auth'; message: string };

export interface GitHubRepoListResult {
  repos: GitHubRepoItem[];
  truncated: boolean;
  limit: number;
}

function safeCloneUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    return validateCloneUrl(value);
  } catch {
    return '';
  }
}

function toRepoItem(value: unknown): GitHubRepoItem | null {
  if (!isRecord(value)) return null;
  const nameWithOwner = typeof value.nameWithOwner === 'string' ? value.nameWithOwner.trim() : '';
  if (!GITHUB_FULL_NAME_RE.test(nameWithOwner)) return null;
  const url = safeCloneUrl(value.url);
  const sshUrl = safeCloneUrl(value.sshUrl);
  if (!url && !sshUrl) return null;
  return {
    nameWithOwner,
    url,
    sshUrl,
    isPrivate: value.isPrivate === true,
  };
}

/** Check local gh availability, login state via `gh auth status` exit code, protocol preference, and orgs. */
export async function checkGhStatus(platform: Platform): Promise<GhAuthState> {
  const cwd = await resolveCwd(platform, '~');
  const auth = await platform.proc.run('/usr/bin/env', ['gh', 'auth', 'status'], { cwd, timeout: GH_TIMEOUT_MS });
  if (auth.code !== 0) {
    const kind = classifyGhError(`${auth.stderr || ''}\n${auth.stdout || ''}`);
    if (kind === 'no-gh') {
      return {
        state: 'no-gh',
        message: 'GitHub CLI (gh) belum terpasang. Pasang gh dari cli.github.com lalu klik Periksa lagi.',
      };
    }
    return {
      state: 'not-auth',
      message: 'GitHub CLI (gh) belum login. Jalankan `gh auth login` di terminal lalu klik Periksa lagi.',
    };
  }

  const [protoRes, orgRes] = await Promise.all([
    platform.proc.run('/usr/bin/env', ['gh', 'config', 'get', 'git_protocol'], { cwd, timeout: 5_000 }).catch(() => null),
    platform.proc.run('/usr/bin/env', ['gh', 'org', 'list', '--limit', '30'], { cwd, timeout: 5_000 }).catch(() => null),
  ]);

  const protocol: GhCloneProtocol = protoRes?.code === 0 && protoRes.stdout.trim().toLowerCase() === 'ssh' ? 'ssh' : 'https';
  const owners = orgRes?.code === 0
    ? orgRes.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => GITHUB_OWNER_RE.test(line))
    : [];

  return { state: 'ready', protocol, owners };
}

/** List repositories accessible through local gh for the signed-in user or a specific owner/organization. */
export async function listGitHubRepos(
  platform: Platform,
  { owner = '', limit = GITHUB_REPO_LIMIT }: { owner?: string; limit?: number } = {},
): Promise<GitHubRepoListResult> {
  const cleanOwner = owner.trim();
  if (cleanOwner && !GITHUB_OWNER_RE.test(cleanOwner)) {
    throw new Error('Nama pemilik atau organisasi GitHub tidak valid.');
  }
  const safeLimit = Math.max(1, Math.min(MAX_GITHUB_REPO_LIMIT, Math.trunc(limit) || GITHUB_REPO_LIMIT));
  const cwd = await resolveCwd(platform, '~');
  const args = [
    'gh', 'repo', 'list',
    ...(cleanOwner ? [cleanOwner] : []),
    '--limit', String(safeLimit + 1),
    '--json', 'nameWithOwner,url,sshUrl,isPrivate',
  ];
  const res = await platform.proc.run('/usr/bin/env', args, { cwd, timeout: GH_TIMEOUT_MS });
  if (res.code !== 0) {
    const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
    const kind = classifyGhError(combined);
    if (kind === 'no-gh') throw new Error('GitHub CLI (gh) belum terpasang di komputer ini.');
    if (kind === 'not-auth') throw new Error('GitHub CLI (gh) belum login. Jalankan `gh auth login` di terminal.');
    const detail = combined.trim().split('\n')[0]?.slice(0, 200) || '';
    throw new Error(detail || 'Gagal memuat daftar repository dari GitHub.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout || '[]');
  } catch {
    throw new Error('Keluaran daftar repository GitHub tidak valid.');
  }
  if (!Array.isArray(parsed)) throw new Error('Keluaran daftar repository GitHub tidak valid.');

  const repos = parsed.map(toRepoItem).filter((item): item is GitHubRepoItem => item !== null);
  return {
    repos: repos.slice(0, safeLimit),
    truncated: repos.length > safeLimit,
    limit: safeLimit,
  };
}

/** Pick the clone URL matching the user's gh git_protocol preference, falling back if needed. */
export function preferredRepoUrl(repo: GitHubRepoItem, protocol: GhCloneProtocol): string {
  return protocol === 'ssh' && repo.sshUrl ? repo.sshUrl : (repo.url || repo.sshUrl);
}
