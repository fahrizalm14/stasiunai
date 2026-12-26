// Git status marks for the Code Editor file tree: one letter per changed file, plus the folders that contain
// a change. Built from `git.status()` entries, so a window shows the status of its own folder only.

import type { GitStatusEntry } from './git.js';

export type GitMark = 'M' | 'U' | 'A' | 'R' | 'D';

export interface GitMarkedFile {
  path: string;
  mark: GitMark;
  entry: GitStatusEntry;
}

export interface GitMarks {
  files: Map<string, GitMarkedFile>;
  folders: Set<string>;
  list: GitMarkedFile[];
}

/** i18n keys for the spoken or tooltip name of each mark. */
export const MARK_LABEL_KEYS: Readonly<Record<GitMark, string>> = {
  M: 'editor.git.modified',
  U: 'editor.git.untracked',
  A: 'editor.git.added',
  R: 'editor.git.renamed',
  D: 'editor.git.deleted',
};

export function markFor(entry: GitStatusEntry): GitMark {
  switch (entry.kind) {
    case 'untracked': return 'U';
    case 'added': return 'A';
    case 'renamed': return 'R';
    case 'deleted': return 'D';
    default: return 'M';
  }
}

/** @param entries Paths relative to the window's folder. */
export function buildGitMarks(entries: readonly GitStatusEntry[] | null | undefined): GitMarks {
  const files = new Map<string, GitMarkedFile>();
  const folders = new Set<string>();
  for (const entry of entries ?? []) {
    const path = String(entry.path ?? '').replace(/\/+$/, '');
    if (!path) continue;
    files.set(path, { path, mark: markFor(entry), entry });
    const parts = path.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) folders.add(parts.slice(0, depth).join('/'));
  }
  const list = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  return { files, folders, list };
}

export const EMPTY_MARKS: GitMarks = buildGitMarks([]);
