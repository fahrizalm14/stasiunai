// Turns a non-https Markdown link from the chat (file:///abs/path#L10, /abs/path, src/x.js) into a
// workspace path. Opening is left to the caller, which validates the path against the project scope.

/**
 * @param {string} href Raw link target.
 * @param {string} cwd Conversation folder (absolute).
 * @returns {{ absPath: string, relPath: string, line: number | null } | null}
 *   relPath is '' when the file lies outside cwd. Null for non-file schemes or unsafe paths.
 */
export function resolveLocalLink(href, cwd) {
  let raw = String(href ?? '').trim();
  if (!raw || raw.includes('\0')) return null;
  const fileScheme = /^file:\/\//i.test(raw);
  if (!fileScheme && /^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  if (fileScheme) raw = raw.replace(/^file:\/\/(?:localhost)?/i, '');
  const hashIndex = raw.indexOf('#');
  const hash = hashIndex >= 0 ? raw.slice(hashIndex + 1) : '';
  raw = raw.slice(0, hashIndex >= 0 ? hashIndex : undefined).replace(/\?.*$/, '');
  try { raw = decodeURIComponent(raw); } catch { return null; }
  if (!raw || raw.includes('\0')) return null;
  // "#L12" (editor links) or a trailing ":12" / ":12:4" (compiler and grep style).
  const suffix = /:(\d+)(?::\d+)?$/.exec(raw);
  if (suffix) raw = raw.slice(0, suffix.index);
  const match = /^L(\d+)/.exec(hash);
  const line = match ? Number(match[1]) : suffix ? Number(suffix[1]) : null;

  const root = String(cwd || '').replace(/\/+$/, '');
  const isAbsolute = raw.startsWith('/');
  if (!isAbsolute && !root) return null;
  const parts = [];
  for (const part of (isAbsolute ? raw : `${root}/${raw}`).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  const absPath = `/${parts.join('/')}`;
  const relPath = root && absPath.startsWith(`${root}/`) ? absPath.slice(root.length + 1) : '';
  return { absPath, relPath, line };
}

/**
 * Open a chat link: previewable files in the Artefak tab, other project files in the editor.
 * The file is checked first so a wrong path gives one clear message instead of an empty editor.
 * @param {string} href
 * @param {{
 *   cwd: string,
 *   exists: (relPath: string) => Promise<boolean>,
 *   isCredential: (relPath: string) => boolean,
 *   isPreviewable: (path: string) => boolean,
 *   openPreview: (absPath: string) => Promise<boolean>,
 *   openEditor: (relPath: string) => Promise<boolean>,
 *   toast: (message: string, options?: { tone?: string }) => void,
 * }} deps
 * @returns {Promise<boolean>} Whether the file opened.
 */
export async function openLocalLink(href, deps) {
  const target = resolveLocalLink(href, deps.cwd);
  if (!target) return false;
  const name = target.relPath || target.absPath.split('/').pop() || target.absPath;
  const fail = message => {
    deps.toast(message, { tone: 'error' });
    return false;
  };
  if (target.relPath && deps.isCredential(target.relPath)) {
    return fail(`${name} tidak dibuka karena berisi kredensial.`);
  }
  if (target.relPath && !(await deps.exists(target.relPath).catch(() => false))) {
    return fail(`${name} tidak ditemukan di folder proyek.`);
  }
  if (deps.isPreviewable(target.absPath) && await deps.openPreview(target.absPath).catch(() => false)) return true;
  if (!target.relPath) return fail(`${name} berada di luar folder proyek, jadi tidak bisa dibuka di sini.`);
  return deps.openEditor(target.relPath).catch(() => false);
}
