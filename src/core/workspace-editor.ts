// Safe workspace file browsing, reading, saving, and basic file management for Code Editor Lite.

import type { DirEntry, Platform } from '../platform/contract.js';
import { getImageMime, normalizePath, readImageDataUrl } from './artifacts.js';
import { isInsidePath, readBoundedFile, realPath } from './scoped-files.js';
import {
  digestText, INVALID_NAME_CHARS, isCredentialPath, resolveSafePath, resolveWorkspaceRoot,
  splitRelPath, validateEntryName, validateRelPath,
} from './workspace-paths.js';

export {
  CREDENTIAL_PATH, digestText, isCredentialPath, resolveSafePath, resolveWorkspaceRoot,
  splitRelPath, validateEntryName, validateRelPath,
} from './workspace-paths.js';
export type { SafePath, SafePathOptions } from './workspace-paths.js';

export const MAX_EDITOR_BYTES = 512 * 1024;
export const MAX_COPY_ENTRIES = 500;

export interface EditorDirEntry {
  name: string;
  relPath: string;
  path: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymbolicLink: boolean;
  credential: boolean;
}

export type UnreadableReason = 'too-large' | 'binary' | 'encoding';

export interface EditableFile {
  relPath: string;
  path: string;
  unreadable: UnreadableReason | null;
  content: string;
  digest: string;
}

export interface SaveResult {
  saved: boolean;
  conflict: boolean;
  digest?: string;
  diskDigest?: string;
}

const join = (dir: string, name: string): string => (dir === '/' ? `/${name}` : `${dir}/${name}`);

/**
 * List direct entries of a workspace subfolder (directories first, then files).
 */
export async function listDir(
  platform: Platform,
  cwd: string,
  relDir = '',
  { showHidden = false }: { showHidden?: boolean } = {},
): Promise<{ root: string, relDir: string, entries: EditorDirEntry[] }> {
  const safe = await resolveSafePath(platform, cwd, relDir, { mustExist: true, file: false, allowCredential: true });
  const raw = await platform.fs.list(safe.path);
  const entries: EditorDirEntry[] = [];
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

function decodeUtf8Strict(base64: string): string | null {
  if (!base64) return '';
  const bytes = typeof Uint8Array.fromBase64 === 'function'
    ? Uint8Array.fromBase64(base64)
    : Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Read a UTF-8 editable file safely with size cap and binary detection.
 */
export async function readEditableFile(platform: Platform, cwd: string, relPath: string): Promise<EditableFile> {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  const { base64, truncated } = await readBoundedFile(platform, safe.path, MAX_EDITOR_BYTES);
  if (truncated) {
    return { relPath: safe.relPath, path: safe.path, unreadable: 'too-large', content: '', digest: '' };
  }
  // Same NUL-byte heuristic as git.js (11008 is a multiple of 4 so base64 stays aligned).
  if (base64 && atob(base64.slice(0, 11008)).includes('\0')) {
    return { relPath: safe.relPath, path: safe.path, unreadable: 'binary', content: '', digest: '' };
  }
  const content = base64 ? decodeUtf8Strict(base64) : '';
  if (content === null) {
    return { relPath: safe.relPath, path: safe.path, unreadable: 'encoding', content: '', digest: '' };
  }
  const digest = await digestText(content);
  return { relPath: safe.relPath, path: safe.path, unreadable: null, content, digest };
}

/**
 * Save UTF-8 text to a workspace file, checking for external modifications unless force is true.
 */
export async function saveEditableFile(
  platform: Platform,
  cwd: string,
  relPath: string,
  content: string,
  { baseDigest = '', force = false }: { baseDigest?: string, force?: boolean } = {},
): Promise<SaveResult> {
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

/** Create a new non-credential file inside a workspace folder. */
export async function createFile(
  platform: Platform,
  cwd: string,
  parentRel: string,
  name: string,
  initialContent = '',
): Promise<{ relPath: string, path: string, digest: string }> {
  const validName = validateEntryName(name);
  const cleanParent = validateRelPath(parentRel || '', { allowEmpty: true });
  const targetRel = cleanParent ? `${cleanParent}/${validName}` : validName;
  const safe = await resolveSafePath(platform, cwd, targetRel, { mustExist: false });
  const text = String(initialContent ?? '');
  await platform.fs.writeText(safe.path, text);
  return { relPath: safe.relPath, path: safe.path, digest: await digestText(text) };
}

/** Create a new folder inside a workspace folder. */
export async function createFolder(
  platform: Platform,
  cwd: string,
  parentRel: string,
  name: string,
): Promise<{ relPath: string, path: string }> {
  const validName = validateEntryName(name);
  const cleanParent = validateRelPath(parentRel || '', { allowEmpty: true });
  const targetRel = cleanParent ? `${cleanParent}/${validName}` : validName;
  const safe = await resolveSafePath(platform, cwd, targetRel, { mustExist: false });
  await platform.fs.mkdirp(safe.path);
  return { relPath: safe.relPath, path: safe.path };
}

/** Rename a file or folder within the same parent directory inside the workspace. */
export async function renameEntry(
  platform: Platform,
  cwd: string,
  relPath: string,
  newName: string,
): Promise<{ oldRelPath: string, relPath: string, path: string }> {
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

/** Move a file or folder inside the workspace to Trash (never deletes root or escaping symlinks). */
export async function trashEntry(platform: Platform, cwd: string, relPath: string): Promise<{ relPath: string }> {
  const cleanRel = validateRelPath(relPath);
  const source = await resolveSafePath(platform, cwd, cleanRel, { mustExist: true, file: false });
  if (source.isSymlinked) throw new Error('Symlink tidak dapat dihapus dari editor.');
  await platform.fs.trash(source.path);
  return { relPath: source.relPath };
}

/** Reveal a workspace file or folder in Finder (no-op on the fake platform). */
export async function revealInFinder(platform: Platform, cwd: string, relPath: string): Promise<void> {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: false, allowCredential: true });
  if (platform.kind === 'fake') return;
  const result = await platform.proc.run('/usr/bin/open', ['-R', safe.path]);
  if (result.code !== 0) throw new Error((result.stderr || '').trim() || 'Gagal menampilkan file di Finder.');
}

/** Open a non-credential workspace file in its default system application. */
export async function openInExternalApp(platform: Platform, cwd: string, relPath: string): Promise<void> {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  await platform.app.openPath(safe.path);
}

/**
 * Read a validated raster image inside the workspace into a data URL.
 * Returns null when the file extension is not a supported raster image.
 */
export async function readWorkspaceImage(
  platform: Platform,
  cwd: string,
  relPath: string,
): Promise<{ relPath: string, path: string, mime: string, dataUrl: string } | null> {
  const safe = await resolveSafePath(platform, cwd, relPath, { mustExist: true, file: true });
  const mime = getImageMime(safe.relPath);
  if (!mime) return null;
  const home = normalizePath(await platform.fs.home());
  const dataUrl = await readImageDataUrl(platform, safe.path, { cwd: safe.root, home });
  return { relPath: safe.relPath, path: safe.path, mime, dataUrl };
}

async function copySingleFile(platform: Platform, srcAbs: string, destAbs: string): Promise<void> {
  if (platform.kind === 'fake') {
    await platform.fs.writeText(destAbs, await platform.fs.readText(srcAbs));
    return;
  }
  const result = await platform.proc.run('/bin/cp', ['-p', '--', srcAbs, destAbs], { timeout: 15000 });
  if (result.code !== 0) {
    throw new Error((result.stderr || '').trim() || 'Gagal menyalin file.');
  }
}

async function uniqueCopyName(
  platform: Platform,
  destParentPath: string,
  baseName: string,
  isDirectory: boolean,
  sameParent: boolean,
): Promise<string> {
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
 */
export async function copyEntry(
  platform: Platform,
  cwd: string,
  srcRelPath: string,
  destParentRel = '',
): Promise<{ relPath: string, path: string, isDirectory: boolean, skipped: number }> {
  const cleanSrc = validateRelPath(srcRelPath);
  const cleanDestParent = validateRelPath(destParentRel || '', { allowEmpty: true });
  const source = await resolveSafePath(platform, cwd, cleanSrc, { mustExist: true, file: false });
  if (source.isSymlinked) throw new Error('Symlink tidak dapat disalin dari editor.');
  const destParent = await resolveSafePath(platform, cwd, cleanDestParent, { mustExist: true, file: false, allowCredential: true });

  const { parentRel: srcParentRel, leaf } = splitRelPath(source.relPath);
  const srcParentPath = srcParentRel ? join(source.root, srcParentRel) : source.root;
  const listing = await platform.fs.list(srcParentPath);
  const meta = (Array.isArray(listing) ? listing : []).find((item: DirEntry) => item?.name === leaf);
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
  const countCopied = (): void => {
    copiedCount += 1;
    if (copiedCount > MAX_COPY_ENTRIES) {
      throw new Error(`Jumlah item yang disalin melebihi batas ${MAX_COPY_ENTRIES} item.`);
    }
  };

  async function copyDir(curSrcPath: string, curSrcRel: string, curDestPath: string): Promise<void> {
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
