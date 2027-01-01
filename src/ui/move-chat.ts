// Rules for moving a chat between projects, shared by the dialog, the sidebar drag and the save step.
import { resolveFolderScope } from '../core/folder-scope.js';
import type { ChatMoveTarget } from '../core/store/chat-move.js';
import type { ChatWorkingLocation } from '../core/store/records.js';
import { setChatMcp } from './chat-mcp.js';
import { setChatNetwork } from './chat-network.js';
import { freeChatFolder } from './free-chat.js';
import { normalizePermission } from './state.js';
import type { AgentId, AppState, Conversation, PermissionPreset } from './state.js';

export interface MoveChatOptions {
  /** Target project folders; omitted uses the primary folder. */
  folderIds?: readonly string[];
  /** Chosen folder of a chat without a project; omitted uses the chat's own folder. */
  folderPath?: string;
}

/** What the next message will use once the chat has moved. */
export interface MovePlan extends ChatMoveTarget {
  additionalDirs: string[];
  permission: PermissionPreset;
  /** The chat uses its own folder under the app data instead of a chosen one. */
  ownFolder: boolean;
}

const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;

/** Why the chat cannot move now, or '' when it can. */
export function moveBlockReason(conv: Conversation, busy: boolean): string {
  const bound = (conv.scopeLocations ?? []).filter(location => location.mode === 'worktree').map(location => location.originPath);
  if (conv.worktree || bound.length) {
    const repos = bound.length ? bound : [conv.worktree?.origin || conv.worktree?.repo || ''];
    const names = repos.filter(Boolean).map(path => `${baseName(path)} (${path})`).join(', ');
    return `Chat ini masih bekerja di worktree${names ? ` untuk ${names}` : ''}. `
      + 'Kembalikan chat ke folder asal lewat menu worktree, lalu pindahkan lagi.';
  }
  return busy ? 'Tunggu tugas chat ini selesai sebelum memindahkannya.' : '';
}

/** Resolve the target context from current project settings. Throws when the project or folders are unavailable. */
export function planMove(
  state: Pick<AppState, 'projects' | 'globalDefaults'>, home: string, conv: Conversation,
  projectId: string | null, { folderIds, folderPath }: MoveChatOptions = {},
): MovePlan {
  const project = projectId === null ? null : state.projects.find(item => item.id === projectId && !item.archived);
  if (project === undefined) throw new Error('Proyek tujuan tidak ditemukan atau sudah diarsipkan.');
  const permission = conv.permissionOverride ? conv.activePermission
    : normalizePermission(project?.permission ?? state.globalDefaults?.permission);
  if (!project) {
    const own = freeChatFolder(home, conv.id);
    const cwd = folderPath || own;
    return { projectId: null, folderIds: null, folderPath: cwd, cwd, additionalDirs: [], permission, remote: false, ownFolder: cwd === own };
  }
  const folders = project.folders ?? [];
  const base = { projectId: project.id, folderPath: null, permission, remote: Boolean(project.remote), ownFolder: false };
  if (!folders.length) {
    const cwd = project.path || (project.internalPath ? `${project.internalPath.replace(/\/+$/, '')}/workspace` : '~');
    return { ...base, folderIds: null, cwd, additionalDirs: [] };
  }
  const scope = resolveFolderScope(
    { id: project.id, name: project.name, path: project.path, internalPath: project.internalPath ?? undefined }, folders, folderIds,
  );
  if (!scope.valid) throw new Error('Pilih minimal satu folder tujuan.');
  return { ...base, folderIds: scope.selectedIds, cwd: scope.cwd, additionalDirs: scope.additionalDirs };
}

/** Apply a saved move to the open chat: history stays, everything bound to the old context goes. */
export function applyMove(conv: Conversation, plan: MovePlan, locations?: ChatWorkingLocation[]): void {
  conv.projectId = plan.projectId;
  if (plan.ownFolder) conv.freeChatId = conv.id;
  else delete conv.freeChatId;
  conv.cwd = plan.cwd;
  conv.additionalDirs = [...plan.additionalDirs];
  conv.selectedFolderIds = plan.folderIds ? [...plan.folderIds] : undefined;
  conv.scopeLocations = locations;
  conv.remote = plan.remote;
  conv.workdirMode = 'project';
  conv.activePermission = plan.permission;
  conv.chatBaseHead = null;
  conv.gitBase = null;
  conv.gitBaseFor = undefined;
  for (const agent of Object.keys(conv.sessions ?? {}) as AgentId[]) delete conv.sessions[agent];
  // Grants only compare folder and permission, so a target with the same path would inherit them.
  setChatNetwork(conv, null);
  setChatMcp(conv, null);
  for (const message of conv.messages) {
    if (message.retryContext) message.retryContext = movedContext(message.retryContext, plan);
  }
}

/** Keep the request of an old attempt, but run it with the target's folders and permission. */
export function movedContext<T extends object>(
  context: T, { cwd, additionalDirs = [], permission, remote }: Pick<MovePlan, 'cwd' | 'permission' | 'remote'> & { additionalDirs?: readonly string[] },
): T {
  const next: Record<string, unknown> = { ...context, cwd, additionalDirs: [...additionalDirs], permission, remote };
  for (const key of ['sessionId', 'networkAccess', 'mcpAccess', 'continuation']) delete next[key];
  return next as T;
}
