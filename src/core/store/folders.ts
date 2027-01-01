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

// Pin implicit locations before changing the project default. The legacy trigger otherwise
// resolves an implicit chat against whichever folder happens to be primary next.
const pinLocations = (condition: string) => `
  UPDATE conversations SET folder_path = (
    SELECT origin_path FROM chat_folders WHERE conversation_id = conversations.id AND position = 0
  ) WHERE project_id = :projectId AND ${condition}
    AND NULLIF(folder_path, '') IS NULL
    AND EXISTS (SELECT 1 FROM chat_folders WHERE conversation_id = conversations.id AND position = 0);
`;

export function createFolderStore(platform: Platform, db: SqliteClient) {
  return {
    async verifyChatFolder(folderId: string, originPath: string): Promise<boolean> {
      const [folder] = await db.query<{ path: string; canonicalPath: string }>(
        'SELECT path, canonical_path AS canonicalPath FROM project_folders WHERE id = :folderId;', { folderId });
      if (!folder || folder.path !== originPath || !await platform.fs.exists(originPath)) return false;
      const location = await projectFolderLocation(platform, originPath).catch(() => null);
      return location?.canonicalPath === folder.canonicalPath;
    },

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
        ${pinLocations('NOT EXISTS (SELECT 1 FROM project_folders WHERE project_id = :projectId)')}
        INSERT INTO project_folders (id, project_id, name, path, canonical_path, position, is_primary)
        SELECT :id, :projectId, :name, :path, :canonicalPath, COALESCE(MAX(position) + 1, 0), count(*) = 0
        FROM project_folders WHERE project_id = :projectId;
        UPDATE projects SET path = :path WHERE id = :projectId
          AND EXISTS (SELECT 1 FROM project_folders WHERE id = :id AND is_primary = 1);`,
      { ...location, id, projectId, name: name?.trim() || location.name });
      return id;
    },

    async changeProjectFolder(projectId: string, folderId: string, action: 'primary' | 'detach' | 'reconnect',
      location?: NonNullable<Awaited<ReturnType<typeof projectFolderLocation>>>): Promise<void> {
      const [result] = await db.transaction<{ allowed: number }>(`
        CREATE TEMP TABLE target_folder AS
          SELECT id, path, canonical_path, is_primary FROM project_folders WHERE project_id = :projectId AND id = :folderId
          AND (:action = 'primary' OR NOT EXISTS (
            SELECT 1 FROM turn_queue q JOIN chat_folders f ON f.conversation_id = q.conversation_id
            WHERE f.folder_id = :folderId AND q.status IN ('queued', 'running')
          ));
        SELECT count(*) AS allowed FROM target_folder;
        ${pinLocations('EXISTS (SELECT 1 FROM target_folder)')}
        INSERT OR IGNORE INTO detached_chat_folders (conversation_id, origin_path)
        SELECT conversation_id, origin_path FROM chat_folders
        WHERE folder_id IN (SELECT id FROM target_folder)
          AND (:action = 'detach' OR (:action = 'reconnect' AND (origin_path <> :path OR :canonicalPath <> (
            SELECT canonical_path FROM target_folder
          ))));
        DELETE FROM project_folders WHERE id IN (SELECT id FROM target_folder) AND :action = 'detach';
        UPDATE project_folders SET path = :path, canonical_path = :canonicalPath
          WHERE id IN (SELECT id FROM target_folder) AND :action = 'reconnect';
        UPDATE project_folders SET is_primary = 0 WHERE project_id = :projectId AND :action = 'primary'
          AND EXISTS (SELECT 1 FROM target_folder);
        UPDATE project_folders SET is_primary = 1 WHERE id = (
          SELECT id FROM project_folders WHERE project_id = :projectId
          ORDER BY (id = :folderId AND :action = 'primary') DESC, position, id LIMIT 1
        ) AND EXISTS (SELECT 1 FROM target_folder)
          AND NOT EXISTS (SELECT 1 FROM project_folders WHERE project_id = :projectId AND is_primary = 1);
        UPDATE projects SET path = COALESCE(
          (SELECT path FROM project_folders WHERE project_id = :projectId AND is_primary = 1), ''
        ) WHERE id = :projectId AND EXISTS (SELECT 1 FROM target_folder);
        DROP TABLE target_folder;`, { projectId, folderId, action, path: location?.path ?? null,
        canonicalPath: location?.canonicalPath ?? null });
      if (!result?.allowed) throw new Error('Folder tidak tersedia atau masih dipakai oleh tugas chat.');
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

    /** Persist a multi-repo (or single-repo) worktree group into chat_folders atomically. */
    async saveChatWorktreeGroup(
      conversationId: string,
      members: readonly {
        folderId: string | null;
        originPath: string;
        worktreePath: string;
        baseHead: string;
        sourceBranch?: string | null;
        snapshotRef?: string | null;
      }[],
    ): Promise<void> {
      if (!members.length) throw new Error('Daftar worktree tidak boleh kosong.');
      const first = members[0]!;
      await db.transaction(`
        DELETE FROM chat_folders WHERE conversation_id = :conversationId;
        INSERT INTO chat_folders (
          conversation_id, folder_id, origin_path, working_path, mode, position,
          source_branch, git_base_head, worktree_path, snapshot_ref, legacy
        )
        SELECT
          :conversationId,
          json_extract(item.value, '$.folderId'),
          json_extract(item.value, '$.originPath'),
          json_extract(item.value, '$.worktreePath'),
          'worktree',
          CAST(item.key AS INTEGER),
          json_extract(item.value, '$.sourceBranch'),
          json_extract(item.value, '$.baseHead'),
          json_extract(item.value, '$.worktreePath'),
          json_extract(item.value, '$.snapshotRef'),
          0
        FROM json_each(:members) item;
        UPDATE conversations SET
          folder_path = :primaryOrigin,
          worktree_path = :primaryWorktree,
          worktree_base = :primaryBase,
          worktree_repo = :primaryOrigin
        WHERE id = :conversationId;`,
      {
        conversationId,
        members: JSON.stringify(members.map(m => ({
          folderId: m.folderId ?? null,
          originPath: m.originPath,
          worktreePath: m.worktreePath,
          baseHead: m.baseHead,
          sourceBranch: m.sourceBranch ?? null,
          snapshotRef: m.snapshotRef ?? null,
        }))),
        primaryOrigin: first.originPath,
        primaryWorktree: first.worktreePath,
        primaryBase: first.baseHead,
      });
    },

    /** Record or clear snapshot_ref for one worktree member in chat_folders. */
    async updateChatFolderSnapshot(conversationId: string, worktreePath: string, snapshotRef: string | null): Promise<void> {
      await db.transaction(`
        UPDATE chat_folders SET snapshot_ref = :snapshotRef
        WHERE conversation_id = :conversationId AND worktree_path = :worktreePath;`,
      { conversationId, worktreePath, snapshotRef });
    },

    /** Return all chat_folders rows for a conversation back to local mode when detaching a worktree group. */
    async clearChatWorktreeGroup(conversationId: string): Promise<void> {
      await db.transaction(`
        UPDATE chat_folders SET
          working_path = origin_path,
          mode = 'local',
          worktree_path = NULL,
          snapshot_ref = NULL
        WHERE conversation_id = :conversationId;
        UPDATE conversations SET
          worktree_path = NULL,
          worktree_base = NULL,
          worktree_repo = NULL
        WHERE id = :conversationId;`,
      { conversationId });
    },

    async getEffectiveChatLocations(conversationId: string, { refreshGit = false } = {}): Promise<ChatWorkingLocation[]> {
      const rows = await db.query<Omit<ChatWorkingLocation, 'pullRequestUrls' | 'detached'> & { pullRequestsJson: string; detached: number }>(`
        SELECT folder_id AS folderId, origin_path AS originPath, working_path AS workingPath,
          mode, position, EXISTS (SELECT 1 FROM detached_chat_folders d
            WHERE d.conversation_id = f.conversation_id AND d.origin_path = f.origin_path) AS detached,
          source_branch AS sourceBranch, git_base_head AS gitBaseHead,
          worktree_path AS worktreePath, snapshot_ref AS snapshotRef,
          (SELECT json_group_array(url) FROM conversation_pull_requests pr
            WHERE pr.conversation_id = f.conversation_id AND pr.folder_origin_path = f.origin_path) AS pullRequestsJson
        FROM chat_folders f WHERE conversation_id = :conversationId ORDER BY position;`, { conversationId });
      return Promise.all(rows.map(async ({ pullRequestsJson, detached, ...row }) => {
        const pullRequestUrls = JSON.parse(pullRequestsJson) as string[];
        if (!refreshGit || !normalizeAbsolutePath(row.workingPath)) return { ...row, detached: Boolean(detached), pullRequestUrls };
        const branch = await runGit(platform, row.workingPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => null);
        return { ...row, detached: Boolean(detached), pullRequestUrls, activeBranch: branch?.code === 0 ? branch.stdout.trim() || null : null };
      }));
    },
  };
}
