// The folders a chat works in, as targets for the Changes, Git Graph and Terminal tabs.

import { normalizeWorkFolder } from '../core/background-work.js';
import { resolveFolderScope } from '../core/folder-scope.js';
import type { Conversation, Project } from './state.js';
import { basenameOf } from './worktree-group-helpers.js';

export interface RepoTarget {
  id: string;
  name: string;
  /** Where the chat edits this folder: the folder itself or its worktree. */
  path: string;
  originPath: string;
  mode: 'local' | 'worktree';
  baseHead: string;
}

/** Targets in folder order. A chat without stored locations uses the folders selected in its project. */
export function repoTargetsFor(
  conv: Conversation | null | undefined,
  project: Project | null | undefined,
): RepoTarget[] {
  if (!conv) return [];
  const folders = project?.folders ?? [];
  const nameOf = (folderId: string | null, path: string) =>
    folders.find(folder => folder.id === folderId)?.name || basenameOf(path);
  const locations = conv.scopeLocations ?? [];
  if (locations.length) {
    return [...locations].sort((a, b) => a.position - b.position).map(location => ({
      id: location.folderId ?? `folder-${location.position}`,
      name: nameOf(location.folderId, location.originPath),
      path: location.workingPath,
      originPath: location.originPath,
      mode: location.mode,
      baseHead: location.gitBaseHead ?? '',
    }));
  }
  if (!project || !folders.length) return [];
  const scope = resolveFolderScope(
    { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
    folders, conv.selectedFolderIds,
  );
  const selected = new Set(scope.selectedIds);
  return folders.filter(folder => selected.has(folder.id)).map(folder => ({
    id: folder.id,
    name: folder.name || basenameOf(folder.path),
    path: folder.path,
    originPath: folder.path,
    mode: 'local' as const,
    baseHead: '',
  }));
}

/** The target to show first: the one the chat's agent runs in. */
export function initialTarget(targets: readonly RepoTarget[], cwd: string): RepoTarget | null {
  return targets.find(target => target.path === cwd) ?? targets[0] ?? null;
}

/** Titles of chats with a running turn in the checkout at `path`. Changing its branch would pull files from under them. */
export function runningChatsIn(path: string, conversations: readonly Conversation[], projects: readonly Project[]): string[] {
  const wanted = normalizeWorkFolder(path);
  return conversations.filter(conv => {
    if (!conv.running || conv.remote) return false;
    const project = projects.find(item => item.id === conv.projectId) ?? null;
    const folders = repoTargetsFor(conv, project).map(target => target.path);
    return [...folders, conv.cwd ?? ''].some(folder => folder && normalizeWorkFolder(folder) === wanted);
  }).map(conv => conv.title);
}

/** True when a new chat of this project may span several folders. */
export function hasMultipleFolders(project: Project | null | undefined): boolean {
  return (project?.folders?.length ?? 0) > 1;
}
