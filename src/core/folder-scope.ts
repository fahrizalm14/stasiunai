// Pure domain helpers for multi-folder chat scope resolution, CLI capability matrix,
// worktree non-Git exclusions, composer pill labels, and deterministic queue locking.

import type { AgentId } from './types.js';
import type { AgentOptions } from './agents/common.js';
import { permissionPreset } from './agents/common.js';
import { normalizeWorkFolder } from './background-work.js';

export interface ScopeFolder {
  id: string;
  name: string;
  path: string;
  primary?: boolean;
  position?: number;
  isGit?: boolean;
  branch?: string | null;
}

export interface ScopeProjectRef {
  id: string;
  name?: string;
  path: string;
  internalPath?: string;
}

export interface ResolvedFolderScope {
  isEmptyProject: boolean;
  cwd: string;
  additionalDirs: string[];
  selectedIds: string[];
  locations: string[];
  valid: boolean;
  error?: string;
}

export interface ScopeSupportInput {
  agent: AgentId;
  permission?: AgentOptions['permission'];
  additionalDirs?: readonly string[];
}

export interface ScopeSupportResult {
  supported: boolean;
  protectWrites: boolean;
  readOnly: boolean;
  reason?: string;
  alternatives?: string[];
  note?: string;
}

export interface WorktreeExclusionSummary {
  hasGit: boolean;
  nonGitFolders: ScopeFolder[];
  message: string | null;
}

export interface ScopePillLabel {
  text: string;
  title: string;
  emptySelection?: boolean;
}

export interface LockableConversation {
  sessions?: Record<string, string>;
  messages?: readonly unknown[];
  worktree?: unknown;
}

const READ_ONLY_ISOLATION_NOTE =
  'Mode Plan memblokir penulisan, tetapi tidak menjamin isolasi baca penuh di luar folder terpilih.';

function sortProjectFolders<T extends ScopeFolder>(folders: readonly T[]): T[] {
  return [...folders].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

function emptyWorkspacePath(project: ScopeProjectRef | null | undefined): string {
  if (project?.internalPath) return `${project.internalPath.replace(/\/+$/, '')}/workspace`;
  return project?.path || '~';
}

/** The workspace is the process root. Only linked folders belong in chat_folders. */
export function workingDirectories(internalPath: string | null | undefined, paths: string[]) {
  const workspace = internalPath ? internalPath.replace(/\/+$/, '') + '/workspace' : paths[0];
  return { cwd: workspace, additionalDirs: paths.filter(path => path !== workspace) };
}

export function resolveFolderScope(
  project: ScopeProjectRef | null | undefined,
  folders: readonly ScopeFolder[],
  selectedIds?: readonly string[] | null,
): ResolvedFolderScope {
  if (!project || folders.length === 0) {
    const workspace = emptyWorkspacePath(project);
    return {
      isEmptyProject: Boolean(project),
      cwd: workspace,
      additionalDirs: [],
      selectedIds: [],
      locations: [workspace],
      valid: true,
    };
  }

  const orderedFolders = sortProjectFolders(folders);
  const selected = !selectedIds?.length ? null : new Set(selectedIds);
  const chosen = selected ? orderedFolders.filter(folder => selected.has(folder.id)) : orderedFolders;

  if (chosen.length === 0) {
    return {
      isEmptyProject: false,
      cwd: '',
      additionalDirs: [],
      selectedIds: [],
      locations: [],
      valid: false,
      error: 'Folder pilihan sudah tidak terhubung. Pilih ulang cakupan proyek.',
    };
  }

  const locations = chosen.map(folder => folder.path);
  return {
    isEmptyProject: false,
    ...workingDirectories(project.internalPath, locations),
    selectedIds: chosen.map(folder => folder.id),
    locations,
    valid: true,
  };
}

/**
 * Capability matrix for Claude Code, Codex, and Antigravity across Plan (`read`), Tanya (`ask`),
 * and Auto (`edit`). Multi-folder Tanya enforces `protectWrites: true` so writes stay bounded to
 * `cwd` + `additionalDirs`, while Auto runs unrestricted outside worktrees and free chats.
 */
export function evaluateScopeSupport({
  agent,
  permission,
  additionalDirs,
}: ScopeSupportInput): ScopeSupportResult {
  const preset = permissionPreset(permission);
  const multiFolder = Boolean(additionalDirs && additionalDirs.length > 0);

  if (!multiFolder) {
    return {
      supported: true,
      protectWrites: false,
      readOnly: preset === 'read',
    };
  }

  if (preset === 'read') {
    return {
      supported: true,
      protectWrites: false,
      readOnly: true,
      note: READ_ONLY_ISOLATION_NOTE,
    };
  }

  // Claude (`--add-dir` + `blockWritesOutsideWorkingDirectories` for file tools + OS sandbox for shell commands),
  // Codex (`workspace-write` + `writableRoots`), and
  // Antigravity (`--sandbox` + `--add-dir`) restrict writes to selected dirs when `protectWrites: true` (Tanya).
  if (agent === 'claude' || agent === 'codex' || agent === 'agy') {
    return {
      supported: true,
      protectWrites: preset === 'ask',
      readOnly: false,
    };
  }

  return {
    supported: false,
    protectWrites: false,
    readOnly: false,
    reason: 'Agen ini belum mendukung cakupan beberapa folder lokal.',
    alternatives: [
      'Pilih 1 folder saja pada cakupan composer',
      'Beralih ke Claude Code, Codex, atau Antigravity',
    ],
  };
}

/** Once a chat has a bound CLI session, messages, or an active worktree, its folder scope is locked. */
export function isScopeLocked(conv: LockableConversation | null | undefined): boolean {
  if (!conv) return false;
  if (conv.worktree) return true;
  if ((conv.messages?.length ?? 0) > 0) return true;
  return Object.values(conv.sessions ?? {}).some(Boolean);
}

/**
 * Explain which non-Git plain folders must be excluded when switching to Worktree mode.
 * Returns null message when all selected folders are Git repositories.
 */
export function explainWorktreeNonGitExclusions(folders: readonly ScopeFolder[]): WorktreeExclusionSummary {
  const gitFolders = folders.filter(folder => folder.isGit === true);
  const nonGitFolders = folders.filter(folder => folder.isGit === false);
  if (nonGitFolders.length === 0) {
    return { hasGit: gitFolders.length > 0, nonGitFolders: [], message: null };
  }
  const names = nonGitFolders.map(folder => folder.name || folder.path).join(', ');
  if (gitFolders.length === 0) {
    return {
      hasGit: false,
      nonGitFolders,
      message: `Mode worktree tidak tersedia karena folder terpilih bukan repositori Git (${names}).`,
    };
  }
  return {
    hasGit: true,
    nonGitFolders,
    message: `Mode worktree hanya berlaku untuk repositori Git. Folder non-Git berikut harus dikecualikan: ${names}.`,
  };
}

/** Compact single-folder label vs multi-folder summary (`X dari Y folder`) for the composer pill. */
export function formatScopePillLabel(
  project: ScopeProjectRef | null | undefined,
  folders: readonly ScopeFolder[],
  selectedIds?: readonly string[] | null,
  fallbackCwd = '~',
): ScopePillLabel {
  if (!project) {
    const label = fallbackCwd.split('/').filter(Boolean).pop() || fallbackCwd;
    return { text: label, title: fallbackCwd };
  }
  if (folders.length === 0) {
    const workspace = emptyWorkspacePath(project);
    return { text: 'Workspace proyek', title: workspace };
  }
  const resolved = resolveFolderScope(project, folders, selectedIds);
  if (!resolved.valid) {
    return {
      text: 'Pilih folder',
      title: resolved.error ?? 'Pilih minimal satu folder proyek.',
      emptySelection: true,
    };
  }
  if (folders.length === 1) {
    const single = folders[0];
    return {
      text: single.name || single.path.split('/').filter(Boolean).pop() || single.path,
      title: single.path,
    };
  }
  const count = resolved.selectedIds.length;
  return {
    text: `${count} dari ${folders.length} folder`,
    title: resolved.locations.join('\n'),
  };
}

/** Deduplicate, normalize, and sort folder paths so multi-folder reservation order is always consistent. */
export function normalizeScopeLocations(paths: readonly (string | null | undefined)[]): string[] {
  const unique = new Set<string>();
  for (const path of paths) {
    if (typeof path !== 'string' || !path.trim()) continue;
    unique.add(normalizeWorkFolder(path));
  }
  return [...unique].sort();
}
