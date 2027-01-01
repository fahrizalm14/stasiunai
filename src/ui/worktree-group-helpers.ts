// UI helpers for multi-repository worktree groups: deriving group members from chat scope locations
// and building pre-flight targets from selected project folders.

import { resolveFolderScope } from '../core/folder-scope.js';
import type { WorktreeContextMember } from '../core/worktree-context.js';
import type { WorktreeGroupMember, WorktreeGroupTarget } from '../core/worktree-group.js';
import type { Conversation, Project } from './state.js';

export const WORKTREE_GROUP_FAILURE_PREFIX = 'worktreeGroupFailure:';

export function basenameOf(path: string): string {
  const clean = path.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) || clean : clean;
}

/**
 * Derive active worktree group members for a conversation from its persisted `scopeLocations`.
 * Returns an empty array when the chat does not have a multi-repo worktree group.
 */
export function worktreeGroupMembersFor(
  conv: Conversation | null | undefined,
  project: Project | null | undefined,
): WorktreeGroupMember[] {
  const locations = conv?.scopeLocations;
  if (!locations?.length) return [];
  const folderNames = new Map((project?.folders ?? []).map(f => [f.id, f.name]));
  const members: WorktreeGroupMember[] = [];
  for (const loc of locations) {
    if (loc.mode !== 'worktree' || !loc.worktreePath) continue;
    const folderId = loc.folderId ?? `folder-${loc.position}`;
    const name = (loc.folderId ? folderNames.get(loc.folderId) : null) || basenameOf(loc.originPath);
    members.push({
      folderId,
      name,
      originPath: loc.originPath,
      repoRoot: loc.originPath,
      worktreePath: loc.worktreePath,
      baseHead: loc.gitBaseHead ?? conv?.worktree?.base ?? '',
      sourceBranch: loc.sourceBranch ?? null,
      snapshotRef: loc.snapshotRef ?? null,
    });
  }
  return members;
}

/**
 * Build worktree context mapping entries for prompt injection.
 */
export function worktreeContextMembersFor(
  conv: Conversation | null | undefined,
  project: Project | null | undefined,
): WorktreeContextMember[] {
  return worktreeGroupMembersFor(conv, project).map((member): WorktreeContextMember => ({
    name: member.name,
    path: member.worktreePath,
    repo: member.originPath,
    base: member.baseHead,
    sourceBranch: member.sourceBranch,
  }));
}

/**
 * Build pre-flight targets for all selected Git folders in a multi-folder project.
 * Only the primary folder receives `project.setupCommand`; other repos never inherit it automatically.
 */
export function selectedGitTargetsFor(
  conv: Conversation,
  project: Project | null,
): WorktreeGroupTarget[] {
  if (!project || !project.folders?.length) return [];
  const scope = resolveFolderScope(
    { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined },
    project.folders,
    conv.selectedFolderIds,
  );
  if (!scope.valid) return [];
  const byId = new Map(project.folders.map(folder => [folder.id, folder]));
  const gitFolders = scope.selectedIds.map(id => byId.get(id)!)
    .filter(folder => conv.worktreeGitPaths?.includes(folder.path) ?? true);
  const primarySetup = project.setupCommand?.trim() || null;
  return gitFolders.map(folder => ({
    folderId: folder.id,
    name: folder.name || basenameOf(folder.path),
    path: folder.path,
    // Do NOT automatically copy the primary repo's setup command to non-primary repos.
    setupCommand: folder.primary ? primarySetup : null,
  }));
}
