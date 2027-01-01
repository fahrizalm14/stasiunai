// Safe Git repository cloning over Platform.proc (HTTPS/SSH only, no shell, strict target checks).

import type { Platform } from '../platform/contract.js';
import { GIT_BIN, GIT_OPTIONS, resolveCwd, runGit } from './git.js';
import { SECRET_RE } from './memory/secrets.js';
import { isInsidePath, normalizeAbsolutePath, realPath } from './scoped-files.js';
import { field } from './untrusted.js';

const CLONE_TIMEOUT_MS = 180_000;
const SCP_SSH_RE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([^\s\0\r\n]+)$/;
const SSH_USER_RE = /^[A-Za-z0-9._-]+$/;

export interface CloneRequest {
  url: string;
  parentDir: string;
  dirName: string;
  signal?: AbortSignal;
}

export interface ClonedRepository {
  path: string;
  canonicalPath: string;
  root: string;
  branch: string;
}

function isErrorCode(error: unknown, code: string): boolean {
  if (field(error, 'code') === code) return true;
  const message = field(error, 'message');
  return typeof message === 'string' && message.startsWith(code);
}

function hasUnsafeSegments(pathname: string): boolean {
  const segments = pathname.split('/').filter(Boolean);
  return segments.length === 0 || segments.some(seg => seg === '.' || seg === '..' || seg.includes('\\'));
}

function looksLikeToken(value: string): boolean {
  return SECRET_RE.test(value) || value.includes(':');
}

/** Validate a repository clone URL: only HTTPS or SSH without embedded tokens or Git flag prefixes. */
export function validateCloneUrl(raw: string): string {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url) throw new Error('URL repository wajib diisi.');
  if (url.startsWith('-')) throw new Error('URL repository tidak boleh diawali tanda hubung.');
  if (/[\s\0\r\n]/.test(url)) throw new Error('URL repository mengandung karakter tidak valid.');
  if (/^(?:ext::|fd::|file:|http:|git:)/i.test(url)) {
    throw new Error('Protokol URL tidak diizinkan. Gunakan URL HTTPS atau SSH.');
  }

  if (/^https:\/\//i.test(url)) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('Format URL HTTPS tidak valid.'); }
    if (parsed.protocol !== 'https:') throw new Error('Protokol URL tidak diizinkan. Gunakan URL HTTPS atau SSH.');
    if (parsed.username || parsed.password) throw new Error('URL tidak boleh mengandung token atau kredensial.');
    if (!parsed.hostname || parsed.hostname.startsWith('-')) throw new Error('Host URL tidak valid.');
    if (parsed.search || parsed.hash) throw new Error('URL repository tidak boleh mengandung parameter query atau fragment.');
    const slashIdx = url.indexOf('/', 'https://'.length);
    const rawPath = slashIdx >= 0 ? url.slice(slashIdx) : '';
    if (hasUnsafeSegments(rawPath) || hasUnsafeSegments(parsed.pathname)) {
      throw new Error('Path repository pada URL tidak valid.');
    }
    return url;
  }

  if (/^ssh:\/\//i.test(url)) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('Format URL SSH tidak valid.'); }
    if (parsed.protocol !== 'ssh:') throw new Error('Protokol URL tidak diizinkan. Gunakan URL HTTPS atau SSH.');
    if (parsed.password) throw new Error('URL tidak boleh mengandung token atau kredensial.');
    if (parsed.username && (!SSH_USER_RE.test(parsed.username) || looksLikeToken(parsed.username))) {
      throw new Error('Nama pengguna SSH pada URL tidak valid.');
    }
    if (!parsed.hostname || parsed.hostname.startsWith('-')) throw new Error('Host URL SSH tidak valid.');
    if (parsed.search || parsed.hash) throw new Error('URL repository tidak boleh mengandung parameter query atau fragment.');
    const slashIdx = url.indexOf('/', 'ssh://'.length);
    const rawPath = slashIdx >= 0 ? url.slice(slashIdx) : '';
    if (hasUnsafeSegments(rawPath) || hasUnsafeSegments(parsed.pathname)) {
      throw new Error('Path repository pada URL SSH tidak valid.');
    }
    return url;
  }

  if (url.includes('://')) {
    throw new Error('Protokol URL tidak diizinkan. Gunakan URL HTTPS atau SSH.');
  }

  const scp = SCP_SSH_RE.exec(url);
  if (!scp) throw new Error('Format URL tidak valid. Gunakan URL HTTPS atau SSH.');
  const [, user, host, repoPath] = scp;
  if (looksLikeToken(user)) throw new Error('URL tidak boleh mengandung token atau kredensial.');
  if (host.startsWith('-') || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    throw new Error('Host URL SSH tidak valid.');
  }
  if (repoPath.startsWith('-') || repoPath.startsWith('/') || /[?#]/.test(repoPath) || hasUnsafeSegments(repoPath)) {
    throw new Error('Path repository pada URL SSH tidak valid.');
  }
  return url;
}

/** Validate a single directory name so clone output stays inside the chosen parent folder. */
export function validateCloneDirName(raw: string): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) throw new Error('Nama direktori wajib diisi.');
  if (name === '.' || name === '..') throw new Error('Nama direktori tidak boleh keluar dari folder tujuan.');
  if (name.startsWith('-')) throw new Error('Nama direktori tidak boleh diawali tanda hubung.');
  if (/[/\\\0\r\n]/.test(name)) throw new Error('Nama direktori harus berupa satu nama folder tanpa pemisah path.');
  return name;
}

/** Derive a safe default directory name from an HTTPS or SSH repository URL. */
export function deriveRepoDirName(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return '';
  const withoutTrail = trimmed.replace(/\/+$/, '');
  const lastPart = withoutTrail.split(/[/:]/).at(-1) ?? '';
  const cleaned = lastPart.replace(/\.git$/i, '').trim();
  try {
    return validateCloneDirName(cleaned);
  } catch {
    return '';
  }
}

/** Preview the final destination path before starting clone, or empty string if inputs are incomplete/invalid. */
export function previewCloneTarget(parentDir: string, dirName: string): string {
  const parent = normalizeAbsolutePath(parentDir.trim());
  if (!parent) return '';
  try {
    const safeName = validateCloneDirName(dirName);
    const target = `${parent === '/' ? '' : parent}/${safeName}`;
    return isInsidePath(parent, target) ? target : '';
  } catch {
    return '';
  }
}

/** Strip credentials, tokens, and noisy progress output from git stderr before showing to the user. */
export function sanitizeCloneError(stderr: string, code: number | null): string {
  const redacted = (stderr || '')
    .replace(/((?:https?|ssh):\/\/)[^@\s]+@/gi, '$1[DISENSOR]@')
    .replace(SECRET_RE, '[DISENSOR]');
  const lines = redacted
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !/^Cloning into\b/i.test(line));
  const fatal = lines.find(line => /^(?:fatal|error):/i.test(line)) ?? lines.at(-1) ?? '';
  const summary = fatal.replace(/^(?:fatal|error):\s*/i, '').slice(0, 200);
  return summary || `Clone repository gagal (kode ${code ?? 'tidak diketahui'}).`;
}

/** Verify that Git is available on the host. */
export async function checkGitAvailable(platform: Platform): Promise<boolean> {
  try {
    const cwd = await resolveCwd(platform, '~');
    const res = await runGit(platform, cwd, ['--version'], undefined, 5_000);
    return res.code === 0;
  } catch {
    return false;
  }
}

/** Validate parent directory and ensure the target directory does not exist with data or escape via symlink. */
export async function validateCloneTarget(
  platform: Platform,
  parentDir: string,
  dirName: string,
): Promise<{ parentCanonical: string; targetPath: string }> {
  const safeName = validateCloneDirName(dirName);
  const absParent = await resolveCwd(platform, parentDir.trim());
  if (!await platform.fs.exists(absParent)) {
    throw new Error('Folder tujuan tidak ditemukan.');
  }
  try {
    await platform.fs.list(absParent);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].some(code => isErrorCode(error, code))) throw error;
    throw new Error('Folder tujuan bukan direktori yang valid.', { cause: error });
  }
  const parentCanonical = await realPath(platform, absParent);
  const targetPath = `${parentCanonical === '/' ? '' : parentCanonical}/${safeName}`;
  if (!isInsidePath(parentCanonical, targetPath)) {
    throw new Error('Lokasi tujuan tidak boleh keluar dari folder tujuan.');
  }
  if (await platform.fs.exists(targetPath)) {
    let entries;
    try {
      entries = await platform.fs.list(targetPath);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].some(code => isErrorCode(error, code))) throw error;
      throw new Error('Tujuan clone sudah ada dan bukan folder kosong.', { cause: error });
    }
    const targetCanonical = await realPath(platform, targetPath);
    if (!isInsidePath(parentCanonical, targetCanonical)) {
      throw new Error('Folder tujuan mengarah keluar dari folder induk.');
    }
    if (entries.length > 0) {
      throw new Error('Folder tujuan sudah berisi data. Pilih folder tujuan atau nama direktori lain.');
    }
  }
  return { parentCanonical, targetPath };
}

/** Clone a repository via Platform.proc.spawn, verify its Git root, and never delete user folders on failure. */
export async function cloneRepository(platform: Platform, request: CloneRequest): Promise<ClonedRepository> {
  const cleanUrl = validateCloneUrl(request.url);
  if (request.signal?.aborted) throw new Error('Clone dibatalkan.');
  if (!await checkGitAvailable(platform)) {
    throw new Error('Git tidak ditemukan di komputer ini. Folder lokal biasa tetap bisa ditambahkan.');
  }
  const { parentCanonical, targetPath } = await validateCloneTarget(platform, request.parentDir, request.dirName);
  if (request.signal?.aborted) throw new Error('Clone dibatalkan.');

  const args = [
    ...GIT_OPTIONS,
    '-c', 'protocol.ext.allow=never',
    'clone', '--', cleanUrl, targetPath,
  ];

  await new Promise<void>((resolve, reject) => {
    const child = platform.proc.spawn(GIT_BIN, args, {
      cwd: parentCanonical,
      env: { GIT_TERMINAL_PROMPT: '0' },
    });
    let stderr = '';
    let settled = false;
    let cancelled = false;
    let timedOut = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      if (err) reject(err); else resolve();
    };

    const onAbort = () => {
      cancelled = true;
      void child.kill('SIGTERM').catch(() => {});
    };

    const timer = setTimeout(() => {
      timedOut = true;
      void child.kill('SIGTERM').catch(() => {});
    }, CLONE_TIMEOUT_MS);

    request.signal?.addEventListener('abort', onAbort, { once: true });
    child.onOutput('stderr', chunk => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    child.onError(error => {
      finish(new Error(sanitizeCloneError(error.message, null)));
    });
    child.onExit((code) => {
      if (cancelled || request.signal?.aborted) return finish(new Error('Clone dibatalkan.'));
      if (timedOut) return finish(new Error('Clone melewati batas waktu. Coba lagi atau periksa koneksi.'));
      if (code !== 0) return finish(new Error(sanitizeCloneError(stderr, code)));
      finish();
    });
  });

  const canonicalPath = await realPath(platform, targetPath);
  const gitRoot = await runGit(platform, canonicalPath, ['rev-parse', '--show-toplevel']);
  const root = gitRoot.code === 0 && !gitRoot.truncated ? normalizeAbsolutePath(gitRoot.stdout.trim()) : '';
  if (!root || root !== canonicalPath) {
    throw new Error('Root repository hasil clone tidak terverifikasi.');
  }
  const branchRes = await runGit(platform, canonicalPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
  return {
    path: targetPath,
    canonicalPath,
    root,
    branch: branchRes?.code === 0 ? branchRes.stdout.trim() : '',
  };
}
