import type { Platform } from '../platform/contract.js';
import { isInsidePath, realPath } from './scoped-files.js';

/** Folders the app may read artifacts from, relative to the user's home directory. */
export interface ArtifactScope {
  cwd?: string;
  home?: string;
  projectRoot?: string;
}

/**
 * Normalize a POSIX path, resolving '~', '.', and '..' segments.
 * Returns '' for input that is not a usable path.
 */
export function normalizePath(input: unknown, home = ''): string {
  if (typeof input !== 'string' || !input || /[\0\r\n]/.test(input)) return '';
  let raw = input;
  if (raw === '~' && home) raw = home;
  else if (raw.startsWith('~/') && home) raw = `${home.replace(/\/+$/, '')}/${raw.slice(2)}`;

  const isAbs = raw.startsWith('/');
  const parts: string[] = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
      else if (!isAbs) parts.push('..');
    } else {
      parts.push(seg);
    }
  }
  return isAbs ? `/${parts.join('/')}` : parts.join('/');
}

/** Resolve a possibly relative path against cwd. */
export function resolveArtifactPath(filePath: unknown, cwd: string, home: string): string {
  if (typeof filePath !== 'string' || !filePath.trim() || /[\0\r\n]/.test(filePath)) return '';
  if (filePath.startsWith('/') || filePath === '~' || filePath.startsWith('~/')) {
    return normalizePath(filePath, home);
  }
  const base = normalizePath(cwd, home);
  if (!base) return '';
  return normalizePath(`${base}/${filePath}`, home);
}

/** Check if an artifact path resides inside cwd, the conversation's project folder, or an app-managed root. */
export function isAllowedArtifactPath(filePath: unknown, { cwd = '', home = '', projectRoot = '' }: ArtifactScope = {}): boolean {
  if (typeof filePath !== 'string' || !filePath.trim() || /[\0\r\n]/.test(filePath)) return false;
  const normHome = normalizePath(home);
  const normCwd = normalizePath(cwd, normHome);
  const normProject = normalizePath(projectRoot, normHome);
  const target = resolveArtifactPath(filePath, normCwd, normHome);
  if (!target || !target.startsWith('/')) return false;

  return Boolean(artifactRoot(target, normCwd, normHome, normProject));
}

// Antigravity CLI keeps per-conversation output in brain/<conversation-id>; older builds used the legacy folder.
export const BRAIN_DIR = '.gemini/antigravity-cli/brain';
export const LEGACY_BRAIN_DIR = '.gemini/antigravity/brain';
// Codex saves built-in image generations in generated_images/<thread-id>.
export const CODEX_IMAGES_DIR = '.codex/generated_images';
export const UPLOADS_DIR = '.stasiunai/uploads';
export const SNAPSHOT_DIR = '.stasiunai/artifacts';
const MANAGED_DIRS = [BRAIN_DIR, LEGACY_BRAIN_DIR, CODEX_IMAGES_DIR, UPLOADS_DIR, SNAPSHOT_DIR];

function artifactRoot(path: string, cwd: string, home: string, projectRoot = ''): string | undefined {
  const roots = home.startsWith('/') && home !== '/' ? MANAGED_DIRS.map(dir => `${home}/${dir}`) : [];
  if (cwd.startsWith('/') && cwd !== '/') roots.push(cwd);
  if (projectRoot.startsWith('/') && projectRoot !== '/') roots.push(projectRoot);
  return roots.find(root => isInsidePath(root, path));
}

/** Return the checked canonical path for the filesystem or an external app. */
export async function checkedArtifactPath(
  platform: Platform,
  filePath: unknown,
  { cwd = '', home = '', projectRoot = '' }: ArtifactScope = {},
  { file = false }: { file?: boolean } = {},
): Promise<string> {
  const normHome = normalizePath(home);
  const normCwd = normalizePath(cwd, normHome);
  const path = resolveArtifactPath(filePath, normCwd, normHome);
  const root = artifactRoot(path, normCwd, normHome, normalizePath(projectRoot, normHome));
  if (!root) throw new Error('Path artifact berada di luar folder yang diizinkan.');

  // A project may itself be a symlink. The app-managed roots must stay at
  // their designated locations under the user's canonical home directory.
  const managed = MANAGED_DIRS.some(dir => `${normHome}/${dir}` === root);
  const canonicalRoot = managed
    ? `${await realPath(platform, normHome)}/${root.slice(normHome.length + 1)}`
    : await realPath(platform, root);
  const canonicalPath = await realPath(platform, path, { file });
  if (!isInsidePath(canonicalRoot, canonicalPath)) {
    throw new Error('Path artifact berada di luar folder yang diizinkan.');
  }
  return canonicalPath;
}

/** Create snapshot parent directories and reject redirected storage paths. */
export async function snapshotDirectory(platform: Platform, home: string, name: string, subfolder?: string): Promise<string> {
  const root = await realPath(platform, normalizePath(home));
  if (root === '/') throw new Error('Folder rumah tidak valid.');
  let dir = root;
  for (const component of [...SNAPSHOT_DIR.split('/'), name, ...(subfolder ? [subfolder] : [])]) {
    dir += `/${component}`;
    if (!await platform.fs.exists(dir)) await platform.fs.mkdirp(dir);
    if (await realPath(platform, dir) !== dir) throw new Error('Folder versi artifact tidak aman.');
  }
  return dir;
}
