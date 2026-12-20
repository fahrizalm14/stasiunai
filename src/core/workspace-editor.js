// Safe workspace file browsing, reading, saving, and basic file management for Code Editor Lite.

import { getImageMime, normalizePath, readImageDataUrl } from './artifacts.js';
import { decodeFileText, isInsidePath, normalizeAbsolutePath, readBoundedFile, realPath } from './scoped-files.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {{ name: string, relPath: string, path: string, isDirectory: boolean, isFile: boolean, isSymbolicLink: boolean, credential: boolean }} EditorDirEntry */

export const MAX_EDITOR_BYTES = 512 * 1024;
export const MAX_COPY_ENTRIES = 500;
export const CREDENTIAL_PATH = /(?:^|\/)(?:\.env(?:[./]|$)|(?:auth|oauth_creds)\.json$)/i;

const INVALID_NAME_CHARS = /[/\\\0\r\n]/;
const MAX_NAME_LENGTH = 255;

/**
 * Return true when a relative path matches a protected credential filename.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isCredentialPath(relPath) {
  return CREDENTIAL_PATH.test(String(relPath ?? ''));
}

/**
 * Validate a single file or folder name (never a path).
 * @param {string} rawName
 * @returns {string}
 */
export function validateEntryName(rawName) {
  const name = String(rawName ?? '').trim();
  if (!name) throw new Error('Nama file atau folder tidak boleh kosong.');
  if (name === '.' || name === '..') throw new Error('Nama file atau folder tidak valid.');
  if (INVALID_NAME_CHARS.test(name)) throw new Error('Nama tidak boleh mengandung garis miring atau karakter kontrol.');
  if (name.length > MAX_NAME_LENGTH) throw new Error('Nama file atau folder terlalu panjang.');
  return name;
}

/**
 * Validate a workspace-relative POSIX path. Empty string is only allowed when allowEmpty is true.
 * @param {string} relPath
 * @param {{ allowEmpty?: boolean }} [opts]
 * @returns {string}
 */
export function validateRelPath(relPath, { allowEmpty = false } = {}) {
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

/**
 * Split a valid relative path into its parent folder relative path and basename.
 * @param {string} relPath
 * @returns {{ parentRel: string, leaf: string }}
 */
export function splitRelPath(relPath) {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return { parentRel: '', leaf: relPath };
  return { parentRel: relPath.slice(0, idx), leaf: relPath.slice(idx + 1) };
}

/**
 * Compute a SHA-256 hex digest for UTF-8 text.
 * @param {string} text
 * @returns {Promise<string>}
 */
export async function digestText(text) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text ?? '')));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Resolve a conversation cwd (supporting '~') to its canonical absolute root path.
 * @param {Platform} platform
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function resolveWorkspaceRoot(platform, cwd) {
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
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 * @param {{ mustExist?: boolean, file?: boolean, allowCredential?: boolean }} [opts]
 * @returns {Promise<{ root: string, relPath: string, expected: string, path: string, isSymlinked: boolean }>}
 */
export async function resolveSafePath(platform, cwd, relPath, { mustExist = true, file = false, allowCredential = false } = {}) {
  const cleanRel = validateRelPath(relPath, { allowEmpty: mustExist && !file });
  if (!allowCredential && cleanRel && isCredentialPath(cleanRel)) {
    throw new Error('File kredensial tidak dapat dibuka atau diubah di editor.');
  }
  const root = await resolveWorkspaceRoot(platform, cwd);
  const join = (base, rel) => (base === '/' ? `/${rel}` : `${base}/${rel}`);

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

/**
 * List direct entries of a workspace subfolder (directories first, then files).
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} [relDir='']
 * @param {{ showHidden?: boolean }} [opts]
 * @returns {Promise<{ root: string, relDir: string, entries: EditorDirEntry[] }>}
 */
export async function listDir(platform, cwd, relDir = '', { showHidden = false } = {}) {
  const safe = await resolveSafePath(platform, cwd, relDir, { mustExist: true, file: false, allowCredential: true });
  const raw = await platform.fs.list(safe.path);
  /** @type {EditorDirEntry[]} */
  const entries = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || (!item.isDirectory && !item.isFile)) continue;
    const name = String(item.name ?? '');
    if (!name || name === '.' || name === '..' || INVALID_NAME_CHARS.test(name)) continue;
    if (!showHidden && name.startsWith('.')) continue;
    const entryRel = safe.relPath ? `${safe.relPath}/${name}` : name;
    const entryPath = safe.path === '/' ? `/${name}` : `${safe.path}/${name}`;
    entries.push({
      name,
      relPath: entryRel,
      path: entryPath,
      isDirectory: Boolean(item.isDirectory),
      isFile: Boolean(item.isFile),
      isSymbolicLink: Boolean(item.isSymbolicLink),
      credential: isCredentialPath(entryRel),
    });
  }
  entries.sort((a, b) => (
    Number(b.isDirectory) - Number(a.isDirectory)
    || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  ));
  return { root: safe.root, relDir: safe.relPath, entries };
}

/**
 * Read a UTF-8 editable file safely with size cap and binary detection.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 * @returns {Promise<{ relPath: string, path: string, unreadable: null|'too-large'|'binary', content: string, digest: string }>}
 */
export async function readEditableFile(platform, cwd, relPath) {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  const { base64, truncated } = await readBoundedFile(platform, safe.path, MAX_EDITOR_BYTES);
  if (truncated) {
    return { relPath: safe.relPath, path: safe.path, unreadable: 'too-large', content: '', digest: '' };
  }
  // Same NUL-byte heuristic as git.js (11008 is a multiple of 4 so base64 stays aligned).
  if (base64 && atob(base64.slice(0, 11008)).includes('\0')) {
    return { relPath: safe.relPath, path: safe.path, unreadable: 'binary', content: '', digest: '' };
  }
  const content = base64 ? decodeFileText(base64) : '';
  const digest = await digestText(content);
  return { relPath: safe.relPath, path: safe.path, unreadable: null, content, digest };
}

/**
 * Save UTF-8 text to a workspace file, checking for external modifications unless force is true.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 * @param {string} content
 * @param {{ baseDigest?: string, force?: boolean }} [opts]
 * @returns {Promise<{ saved: boolean, conflict: boolean, digest?: string, diskDigest?: string }>}
 */
export async function saveEditableFile(platform, cwd, relPath, content, { baseDigest = '', force = false } = {}) {
  const cleanRel = validateRelPath(relPath);
  if (isCredentialPath(cleanRel)) {
    throw new Error('File kredensial tidak dapat dibuka atau diubah di editor.');
  }
  const root = await resolveWorkspaceRoot(platform, cwd);
  const expected = root === '/' ? `/${cleanRel}` : `${root}/${cleanRel}`;
  const exists = await platform.fs.exists(expected);

  let targetPath = expected;
  if (exists) {
    const safe = await resolveSafePath(platform, cwd, cleanRel, { mustExist: true, file: true });
    if (safe.isSymlinked) throw new Error('File symlink tidak dapat ditimpa langsung dari editor.');
    targetPath = safe.path;
    if (!force && baseDigest) {
      const current = await readEditableFile(platform, cwd, cleanRel);
      const diskDigest = current.unreadable ? '' : current.digest;
      if (diskDigest !== baseDigest) {
        return { saved: false, conflict: true, diskDigest };
      }
    }
  } else {
    await resolveSafePath(platform, cwd, cleanRel, { mustExist: false });
    if (!force && baseDigest) {
      return { saved: false, conflict: true, diskDigest: '' };
    }
  }

  const text = String(content ?? '');
  await platform.fs.writeText(targetPath, text);
  return { saved: true, conflict: false, digest: await digestText(text) };
}

/**
 * Create a new non-credential file inside a workspace folder.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} parentRel
 * @param {string} name
 * @param {string} [initialContent='']
 * @returns {Promise<{ relPath: string, path: string, digest: string }>}
 */
export async function createFile(platform, cwd, parentRel, name, initialContent = '') {
  const validName = validateEntryName(name);
  const cleanParent = validateRelPath(parentRel || '', { allowEmpty: true });
  const targetRel = cleanParent ? `${cleanParent}/${validName}` : validName;
  const safe = await resolveSafePath(platform, cwd, targetRel, { mustExist: false });
  const text = String(initialContent ?? '');
  await platform.fs.writeText(safe.path, text);
  return { relPath: safe.relPath, path: safe.path, digest: await digestText(text) };
}

/**
 * Create a new folder inside a workspace folder.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} parentRel
 * @param {string} name
 * @returns {Promise<{ relPath: string, path: string }>}
 */
export async function createFolder(platform, cwd, parentRel, name) {
  const validName = validateEntryName(name);
  const cleanParent = validateRelPath(parentRel || '', { allowEmpty: true });
  const targetRel = cleanParent ? `${cleanParent}/${validName}` : validName;
  const safe = await resolveSafePath(platform, cwd, targetRel, { mustExist: false });
  await platform.fs.mkdirp(safe.path);
  return { relPath: safe.relPath, path: safe.path };
}

/**
 * Rename a file or folder within the same parent directory inside the workspace.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 * @param {string} newName
 * @returns {Promise<{ oldRelPath: string, relPath: string, path: string }>}
 */
export async function renameEntry(platform, cwd, relPath, newName) {
  const cleanRel = validateRelPath(relPath);
  const validName = validateEntryName(newName);
  const source = await resolveSafePath(platform, cwd, cleanRel, { mustExist: true, file: false });
  if (source.isSymlinked) throw new Error('Symlink tidak dapat diganti nama dari editor.');
  const { parentRel } = splitRelPath(source.relPath);
  const targetRel = parentRel ? `${parentRel}/${validName}` : validName;
  if (targetRel === source.relPath) {
    return { oldRelPath: source.relPath, relPath: source.relPath, path: source.path };
  }
  const dest = await resolveSafePath(platform, cwd, targetRel, { mustExist: false });
  await platform.fs.rename(source.path, dest.path);
  return { oldRelPath: source.relPath, relPath: dest.relPath, path: dest.path };
}

/**
 * Move a file or folder inside the workspace to Trash (never deletes root or escaping symlinks).
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 * @returns {Promise<{ relPath: string }>}
 */
export async function trashEntry(platform, cwd, relPath) {
  const cleanRel = validateRelPath(relPath);
  const source = await resolveSafePath(platform, cwd, cleanRel, { mustExist: true, file: false });
  if (source.isSymlinked) throw new Error('Symlink tidak dapat dihapus dari editor.');
  await platform.fs.trash(source.path);
  return { relPath: source.relPath };
}

/**
 * Reveal a workspace file or folder in Finder (no-op on the fake platform).
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 */
export async function revealInFinder(platform, cwd, relPath) {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: false, allowCredential: true });
  if (platform.kind === 'fake') return;
  const result = await platform.proc.run('/usr/bin/open', ['-R', safe.path]);
  if (result.code !== 0) throw new Error((result.stderr || '').trim() || 'Gagal menampilkan file di Finder.');
}

/**
 * Open a non-credential workspace file in its default system application.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 */
export async function openInExternalApp(platform, cwd, relPath) {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  await platform.app.openPath(safe.path);
}

/**
 * Read a validated raster image inside the workspace into a data URL.
 * Returns null when the file extension is not a supported raster image.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} relPath
 * @returns {Promise<{ relPath: string, path: string, mime: string, dataUrl: string } | null>}
 */
export async function readWorkspaceImage(platform, cwd, relPath) {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  const mime = getImageMime(safe.relPath);
  if (!mime) return null;
  const home = normalizePath(await platform.fs.home());
  const dataUrl = await readImageDataUrl(platform, safe.path, { cwd: safe.root, home });
  return { relPath: safe.relPath, path: safe.path, mime, dataUrl };
}

async function copySingleFile(platform, srcAbs, destAbs) {
  if (platform.kind === 'fake') {
    await platform.fs.writeText(destAbs, await platform.fs.readText(srcAbs));
    return;
  }
  const result = await platform.proc.run('/bin/cp', ['-p', '--', srcAbs, destAbs], { timeout: 15000 });
  if (result.code !== 0) {
    throw new Error((result.stderr || '').trim() || 'Gagal menyalin file.');
  }
}

async function uniqueCopyName(platform, destParentPath, baseName, isDirectory, sameParent) {
  const join = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
  if (!sameParent && !(await platform.fs.exists(join(destParentPath, baseName)))) {
    return baseName;
  }
  const dot = !isDirectory ? baseName.lastIndexOf('.') : -1;
  const hasExt = dot > 0;
  const stem = hasExt ? baseName.slice(0, dot) : baseName;
  const ext = hasExt ? baseName.slice(dot) : '';
  for (let i = 1; i <= 1000; i += 1) {
    const suffix = i === 1 ? ' copy' : ` copy ${i}`;
    const candidate = `${stem}${suffix}${ext}`;
    if (!(await platform.fs.exists(join(destParentPath, candidate)))) return candidate;
  }
  throw new Error('Tidak dapat menentukan nama salinan baru.');
}

/**
 * Copy a file or folder safely into destParentRel inside the same workspace.
 * Skips symlinks and credential files during recursive folder copy.
 * @param {Platform} platform
 * @param {string} cwd
 * @param {string} srcRelPath
 * @param {string} [destParentRel='']
 * @returns {Promise<{ relPath: string, path: string, isDirectory: boolean, skipped: number }>}
 */
export async function copyEntry(platform, cwd, srcRelPath, destParentRel = '') {
  const cleanSrc = validateRelPath(srcRelPath);
  const cleanDestParent = validateRelPath(destParentRel || '', { allowEmpty: true });
  const source = await resolveSafePath(platform, cwd, cleanSrc, { mustExist: true, file: false });
  if (source.isSymlinked) throw new Error('Symlink tidak dapat disalin dari editor.');
  const destParent = await resolveSafePath(platform, cwd, cleanDestParent, { mustExist: true, file: false, allowCredential: true });

  const { parentRel: srcParentRel, leaf } = splitRelPath(source.relPath);
  const join = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
  const srcParentPath = srcParentRel ? join(source.root, srcParentRel) : source.root;
  const listing = await platform.fs.list(srcParentPath);
  const meta = (Array.isArray(listing) ? listing : []).find(item => item?.name === leaf);
  if (!meta || meta.isSymbolicLink || (!meta.isFile && !meta.isDirectory)) {
    throw new Error('File atau folder sumber tidak dapat disalin.');
  }

  const isDirectory = Boolean(meta.isDirectory);
  if (isDirectory && (cleanDestParent === source.relPath || cleanDestParent.startsWith(`${source.relPath}/`))) {
    throw new Error('Folder tidak dapat disalin ke dalam dirinya sendiri.');
  }

  const destName = await uniqueCopyName(platform, destParent.path, leaf, isDirectory, destParent.path === srcParentPath);
  const destRel = destParent.relPath ? `${destParent.relPath}/${destName}` : destName;
  if (isCredentialPath(destRel)) {
    throw new Error('File kredensial tidak dapat disalin di editor.');
  }
  const destPath = join(destParent.path, destName);
  if (!isInsidePath(source.root, destPath)) {
    throw new Error('Tujuan salinan berada di luar folder kerja.');
  }

  if (!isDirectory) {
    await copySingleFile(platform, source.path, destPath);
    return { relPath: destRel, path: destPath, isDirectory: false, skipped: 0 };
  }

  let copiedCount = 0;
  let skipped = 0;
  const countCopied = () => {
    copiedCount += 1;
    if (copiedCount > MAX_COPY_ENTRIES) {
      throw new Error(`Jumlah item yang disalin melebihi batas ${MAX_COPY_ENTRIES} item.`);
    }
  };

  async function copyDir(curSrcPath, curSrcRel, curDestPath) {
    countCopied();
    await platform.fs.mkdirp(curDestPath);
    const entries = await platform.fs.list(curSrcPath);
    for (const item of Array.isArray(entries) ? entries : []) {
      const name = String(item?.name ?? '');
      if (!name || name === '.' || name === '..' || INVALID_NAME_CHARS.test(name)) {
        skipped += 1;
        continue;
      }
      if (item.isSymbolicLink || (!item.isFile && !item.isDirectory)) {
        skipped += 1;
        continue;
      }
      const childRel = `${curSrcRel}/${name}`;
      if (isCredentialPath(childRel)) {
        skipped += 1;
        continue;
      }
      const childSrc = join(curSrcPath, name);
      const canonicalChild = await realPath(platform, childSrc);
      if (canonicalChild !== childSrc || !isInsidePath(source.root, canonicalChild)) {
        skipped += 1;
        continue;
      }
      const childDest = join(curDestPath, name);
      if (item.isDirectory) {
        await copyDir(canonicalChild, childRel, childDest);
      } else {
        countCopied();
        await copySingleFile(platform, canonicalChild, childDest);
      }
    }
  }

  await copyDir(source.path, source.relPath, destPath);
  return { relPath: destRel, path: destPath, isDirectory: true, skipped };
}
