// Path rules for Code Editor Lite: relative path and name validation, credential filtering, and
// symlink-safe resolution inside the workspace root.

import type { Platform } from '../platform/contract.js';
import { isInsidePath, normalizeAbsolutePath, realPath } from './scoped-files.js';

export const CREDENTIAL_PATH = /(?:^|\/)(?:\.env(?:[./]|$)|(?:auth|oauth_creds)\.json$)/i;

export const INVALID_NAME_CHARS = /[/\\\0\r\n]/;
const MAX_NAME_LENGTH = 255;

export interface SafePathOptions {
  mustExist?: boolean;
  file?: boolean;
  allowCredential?: boolean;
}

export interface SafePath {
  root: string;
  relPath: string;
  expected: string;
  path: string;
  isSymlinked: boolean;
}

/** Return true when a relative path matches a protected credential filename. */
export function isCredentialPath(relPath: string): boolean {
  return CREDENTIAL_PATH.test(String(relPath ?? ''));
}

/** Validate a single file or folder name (never a path). */
export function validateEntryName(rawName: string): string {
  const name = String(rawName ?? '').trim();
  if (!name) throw new Error('Nama file atau folder tidak boleh kosong.');
  if (name === '.' || name === '..') throw new Error('Nama file atau folder tidak valid.');
  if (INVALID_NAME_CHARS.test(name)) throw new Error('Nama tidak boleh mengandung garis miring atau karakter kontrol.');
  if (name.length > MAX_NAME_LENGTH) throw new Error('Nama file atau folder terlalu panjang.');
  return name;
}

/** Validate a workspace-relative POSIX path. Empty string is only allowed when allowEmpty is true. */
export function validateRelPath(relPath: unknown, { allowEmpty = false }: { allowEmpty?: boolean } = {}): string {
  if (typeof relPath !== 'string') throw new Error('Path tidak valid.');
  if (relPath === '') {
    if (allowEmpty) return '';
    throw new Error('Path tidak boleh kosong.');
  }
  if (/[\0\r\n\\]/.test(relPath)) throw new Error('Path mengandung karakter tidak valid.');
  if (relPath.startsWith('/') || relPath.startsWith('~')) {
    throw new Error('Path harus relatif terhadap folder kerja.');
  }
  const segments = relPath.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error('Path tidak boleh mengandung segmen relatif.');
  }
  return relPath;
}

/** Split a valid relative path into its parent folder relative path and basename. */
export function splitRelPath(relPath: string): { parentRel: string, leaf: string } {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return { parentRel: '', leaf: relPath };
  return { parentRel: relPath.slice(0, idx), leaf: relPath.slice(idx + 1) };
}

/** Compute a SHA-256 hex digest for UTF-8 text. */
export async function digestText(text: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text ?? '')));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Resolve a conversation cwd (supporting '~') to its canonical absolute root path. */
export async function resolveWorkspaceRoot(platform: Platform, cwd: string): Promise<string> {
  const raw = String(cwd || '~');
  const home = raw === '~' || raw.startsWith('~/') ? await platform.fs.home() : '';
  const expanded = raw === '~' ? home : raw.startsWith('~/') ? `${home.replace(/\/+$/, '')}/${raw.slice(2)}` : raw;
  const abs = normalizeAbsolutePath(expanded);
  if (!abs) throw new Error('Folder kerja harus berupa path absolut.');
  return realPath(platform, abs);
}

/**
 * Validate and resolve a relative path strictly inside the workspace root.
 * Rejects credential files and symlinks escaping the workspace.
 */
export async function resolveSafePath(
  platform: Platform,
  cwd: string,
  relPath: string,
  { mustExist = true, file = false, allowCredential = false }: SafePathOptions = {},
): Promise<SafePath> {
  const cleanRel = validateRelPath(relPath, { allowEmpty: mustExist && !file });
  if (!allowCredential && cleanRel && isCredentialPath(cleanRel)) {
    throw new Error('File kredensial tidak dapat dibuka atau diubah di editor.');
  }
  const root = await resolveWorkspaceRoot(platform, cwd);
  const join = (base: string, rel: string): string => (base === '/' ? `/${rel}` : `${base}/${rel}`);

  if (mustExist) {
    const expected = cleanRel ? join(root, cleanRel) : root;
    const canonical = await realPath(platform, expected, { file });
    const inside = cleanRel === '' ? canonical === root : isInsidePath(root, canonical);
    if (!inside) throw new Error('Path berada di luar folder kerja.');
    return { root, relPath: cleanRel, expected, path: canonical, isSymlinked: canonical !== expected };
  }

  const { parentRel, leaf } = splitRelPath(cleanRel);
  const validLeaf = validateEntryName(leaf);
  if (!allowCredential && isCredentialPath(parentRel ? `${parentRel}/${validLeaf}` : validLeaf)) {
    throw new Error('File kredensial tidak dapat dibuat atau diubah di editor.');
  }
  const expectedParent = parentRel ? join(root, parentRel) : root;
  const canonicalParent = await realPath(platform, expectedParent);
  const parentInside = canonicalParent === root || isInsidePath(root, canonicalParent);
  if (!parentInside) throw new Error('Folder tujuan berada di luar folder kerja.');
  const expected = join(canonicalParent, validLeaf);
  if (!isInsidePath(root, expected)) throw new Error('Path tujuan berada di luar folder kerja.');
  const exists = await platform.fs.exists(expected);
  if (exists) throw new Error('File atau folder sudah ada.');
  return { root, relPath: parentRel ? `${parentRel}/${validLeaf}` : validLeaf, expected, path: expected, isSymlinked: false };
}
