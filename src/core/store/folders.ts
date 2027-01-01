import type { Platform } from '../../platform/contract.js';
import { runGit } from '../git.js';
import { appProjectFolder } from '../cli-skills.js';
import { projectStoragePath, projectStorageRoot } from '../project-storage.js';
import { normalizeAbsolutePath, realPath } from '../scoped-files.js';
import type { ChatWorkingLocation, ProjectFolderRecord } from './records.js';
import type { SqliteClient } from './sqlite.js';

export async function projectFolderLocation(platform: Platform, source: string, legacy = false) {
  if (source === '') return null;
  const home = source.startsWith('/') ? '' : await platform.fs.home();
  const absolute = source === '~' || source.startsWith('~/') ? home + source.slice(1)
    : source.startsWith('/') ? source : `${home}/${source}`;
  const normalized = normalizeAbsolutePath(absolute);
  if (!normalized && !legacy) throw new Error('Path folder proyek tidak valid.');
  const path = normalized ? absolute : source;
  // Old databases can refer to offline or missing folders. Preserve their original location.
  const canonicalPath = normalized ? await realPath(platform, normalized).catch(error => {
    if (legacy) return normalized;
    throw error;
  }) : path;
  return { path, canonicalPath, name: normalized.split('/').pop() || path };
}

export async function prepareFolderMigration(platform: Platform, db: SqliteClient) {
  const home = await platform.fs.home();
  const rows = await db.query<{ id: string; source: string }>('SELECT id, path AS source FROM projects;');
  const locations = new Map<string, Awaited<ReturnType<typeof projectFolderLocation>>>();
  const projects = [];
  for (const { id, source } of rows) {
    if (!locations.has(source)) locations.set(source, await projectFolderLocation(platform, source, true));
    const legacyRoot = locations.get(source)?.canonicalPath ?? null;
    const originalPath = locations.get(source)?.path;
    const candidates = [...new Set([legacyRoot, originalPath])].filter((path): path is string => Boolean(path));
    let internalPath: string | undefined;
    for (const path of candidates) {
      const old = home + '/' + appProjectFolder(path);
      if (await platform.fs.exists(old)) { internalPath = old; break; }
    }
    projects.push({ id, internalPath: internalPath ?? projectStoragePath(home, id), legacyRoot });
  }
  return {
    projectsRoot: projectStorageRoot(home),
    projects: JSON.stringify(projects),
    locations: JSON.stringify([...locations].filter(([source]) => source).map(([source, location]) => ({ source, ...location }))),
  };
}

export function createFolderStore(platform: Platform, db: SqliteClient) {
  return {
    async listProjectFolders(projectId: string): Promise<ProjectFolderRecord[]> {
      const rows = await db.query<Omit<ProjectFolderRecord, 'primary'> & { primary: number }>(`
        SELECT id, project_id AS projectId, name, path, canonical_path AS canonicalPath,
          position, is_primary AS "primary"
        FROM project_folders WHERE project_id = :projectId ORDER BY position, id;`, { projectId });
      return rows.map(row => ({ ...row, primary: Boolean(row.primary) }));
    },

    async addProjectFolder(projectId: string, path: string, name?: string): Promise<string> {
      const location = await projectFolderLocation(platform, path);
      if (!location) throw new Error('Path folder proyek tidak valid.');
      const id = crypto.randomUUID();
      await db.transaction(`
        INSERT INTO project_folders (id, project_id, name, path, canonical_path, position, is_primary)
        SELECT :id, :projectId, :name, :path, :canonicalPath, COALESCE(MAX(position) + 1, 0), count(*) = 0
        FROM project_folders WHERE project_id = :projectId;
        UPDATE projects SET path = :path WHERE id = :projectId
          AND EXISTS (SELECT 1 FROM project_folders WHERE id = :id AND is_primary = 1);`,
      { ...location, id, projectId, name: name?.trim() || location.name });
      return id;
    },

    /** Store the initial selection atomically, using the primary folder as cwd only if selected. */
    async selectChatFolders(conversationId: string, folderIds: readonly string[]): Promise<void> {
      if (!folderIds.length) throw new Error('Pilih minimal satu folder.');
      await db.transaction(`
        DELETE FROM chat_folders WHERE conversation_id = :conversationId;
        INSERT INTO chat_folders (conversation_id, folder_id, origin_path, working_path, mode, position)
        SELECT :conversationId, f.id, f.path, f.path, 'local',
          row_number() OVER (ORDER BY f.is_primary DESC, input.key) - 1
        FROM json_each(:folderIds) input
        LEFT JOIN conversations c ON c.id = :conversationId AND c.worktree_path IS NULL
          AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE conversation_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = c.id)
          AND NOT EXISTS (SELECT 1 FROM turn_queue WHERE conversation_id = c.id)
        LEFT JOIN project_folders f ON f.id = input.value AND f.project_id = c.project_id;`,
      { conversationId, folderIds: JSON.stringify(folderIds) });
    },

    async getEffectiveChatLocations(conversationId: string, { refreshGit = false } = {}): Promise<ChatWorkingLocation[]> {
      const rows = await db.query<Omit<ChatWorkingLocation, 'pullRequestUrls'> & { pullRequestsJson: string }>(`
        SELECT folder_id AS folderId, origin_path AS originPath, working_path AS workingPath,
          mode, position, source_branch AS sourceBranch, git_base_head AS gitBaseHead,
          worktree_path AS worktreePath, snapshot_ref AS snapshotRef,
          (SELECT json_group_array(url) FROM conversation_pull_requests pr
            WHERE pr.conversation_id = f.conversation_id AND pr.folder_origin_path = f.origin_path) AS pullRequestsJson
        FROM chat_folders f WHERE conversation_id = :conversationId ORDER BY position;`, { conversationId });
      return Promise.all(rows.map(async ({ pullRequestsJson, ...row }) => {
        const pullRequestUrls = JSON.parse(pullRequestsJson) as string[];
        if (!refreshGit || !normalizeAbsolutePath(row.workingPath)) return { ...row, pullRequestUrls };
        const branch = await runGit(platform, row.workingPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
        return { ...row, pullRequestUrls, activeBranch: branch?.code === 0 ? branch.stdout.trim() || null : null };
      }));
    },
  };
}
