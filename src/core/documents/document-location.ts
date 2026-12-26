// Decides which editor folder an artifact document belongs to. The chat's own output folder and its working
// folder open directly; any other folder needs the user's permission first (see document-opener.js).

import { normalizePath, SNAPSHOT_DIR } from '../artifact-paths.js';
import { safeArtifactName } from '../artifacts.js';
import { documentKindForPath } from './document-kinds.js';
import { isInsidePath, realPath } from '../scoped-files.js';
import { isCredentialPath, resolveWorkspaceRoot } from '../workspace-editor.js';
import type { Platform } from '../../platform/contract.js';

export interface DocumentLocation {
  cwd: string;
  relPath: string;
}

/** Path suffix (below the home folder) of the folder a chat delivers its files to. */
export function chatOutputSuffix(conversationId: string): string {
  return `${SNAPSHOT_DIR}/${safeArtifactName(conversationId)}/output`;
}

/** Return true when an absolute folder is some chat's output folder. */
export function isChatOutputFolder(folder: string): boolean {
  const parts = String(folder ?? '').split(`/${SNAPSHOT_DIR}/`);
  return parts.length === 2 && /^[^/]+\/output$/.test(parts[1]);
}

/**
 * Find the editor folder and relative path for a document, or null when it is outside both allowed folders.
 * Links are resolved first, so a link that leaves an allowed folder is refused.
 */
export async function locateDocument(
  platform: Platform,
  filePath: string,
  { cwd = '', conversationId = '' }: { cwd?: string; conversationId?: string },
): Promise<DocumentLocation | null> {
  const path = normalizePath(filePath);
  if (!path.startsWith('/')) return null;
  const canonical = await realPath(platform, path, { file: true }).catch(() => '');
  if (!canonical) return null;

  if (conversationId) {
    const home = await realPath(platform, normalizePath(await platform.fs.home())).catch(() => '');
    const output = `${home}/${chatOutputSuffix(conversationId)}`;
    if (home && isInsidePath(output, canonical)) return { cwd: output, relPath: canonical.slice(output.length + 1) };
  }
  if (!cwd) return null;
  const root = await resolveWorkspaceRoot(platform, cwd).catch(() => '');
  if (!root || !isInsidePath(root, canonical)) return null;
  return { cwd, relPath: canonical.slice(root === '/' ? 1 : root.length + 1) };
}

/**
 * Describe a document outside the allowed folders by its real folder, so permission is asked for the place that
 * will actually be read and written. Null for missing files, credentials, and anything that is not a document.
 */
export async function locateOutsideDocument(platform: Platform, filePath: string): Promise<DocumentLocation | null> {
  const path = normalizePath(filePath);
  if (!path.startsWith('/')) return null;
  const canonical = await realPath(platform, path, { file: true }).catch(() => '');
  if (!canonical || !documentKindForPath(canonical) || isCredentialPath(canonical)) return null;
  const cut = canonical.lastIndexOf('/');
  return { cwd: canonical.slice(0, cut) || '/', relPath: canonical.slice(cut + 1) };
}
