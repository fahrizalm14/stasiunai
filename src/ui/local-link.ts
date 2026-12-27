// Turns a non-https Markdown link from the chat (file:///abs/path#L10, /abs/path, src/x.js) into a
// workspace path. Opening is left to the caller, which validates the path against the project scope.

import { resolveBrowserUrl } from '../core/browser-url.js';

export interface LocalLinkTarget {
  absPath: string;
  /** Empty when the file lies outside cwd. */
  relPath: string;
  line: number | null;
}

/**
 * Returns null for non-file schemes or unsafe paths.
 * @param href Raw link target.
 * @param cwd Conversation folder (absolute).
 */
export function resolveLocalLink(href: string, cwd: string): LocalLinkTarget | null {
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
  const parts: string[] = [];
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
 * Route an http/https link from the chat. Local servers open in the Browser panel; GitHub, other sites,
 * and ⌘-click/Ctrl-click always open in the system browser.
 * @returns Whether the link was a web link.
 */
export function openWebLink(
  href: string,
  deps: { openInPanel: (url: string) => void; openOutside: (url: string) => void },
  opts: { external?: boolean } = {},
): boolean {
  if (!/^https?:\/\//i.test(href) || !URL.canParse(href)) return false;
  if (opts.external) {
    deps.openOutside(href);
    return true;
  }
  const target = resolveBrowserUrl(href);
  if ('url' in target && target.local) deps.openInPanel(target.url);
  else deps.openOutside(href);
  return true;
}

export interface LocalLinkDeps {
  cwd: string;
  exists: (relPath: string) => Promise<boolean>;
  isCredential: (relPath: string) => boolean;
  isPreviewable: (path: string) => boolean;
  openPreview: (absPath: string) => Promise<boolean>;
  openEditor: (relPath: string) => Promise<boolean>;
  toast: (message: string, options?: { tone?: string }) => void;
}

/**
 * Open a chat link: previewable files in the Artefak tab, other project files in the editor.
 * The file is checked first so a wrong path gives one clear message instead of an empty editor.
 * @returns Whether the file opened.
 */
export async function openLocalLink(href: string, deps: LocalLinkDeps): Promise<boolean> {
  const target = resolveLocalLink(href, deps.cwd);
  if (!target) return false;
  const name = target.relPath || target.absPath.split('/').pop() || target.absPath;
  const fail = (message: string): false => {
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
