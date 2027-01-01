import type { Platform } from '../../platform/contract.js';
import { migrate, type Migration } from './migrate.js';
import { createChatMoveStore } from './chat-move.js';
import { createSqlite } from './sqlite.js';
import { conversationOrder, filterConversations, matchConversations, searchTerms, type ConversationFilter } from './search.js';
import { createHandoffStore } from './handoffs.js';
import { createSessionMemoryStore } from './session-memories.js';
import { createTurnStore } from './turns.js';
import { createChatPullRequestStore } from './chat-pull-requests.js';
import { createWorkspaceStore } from './workspace.js';
import { createArtifactRetentionStore } from './artifact-retention.js';
import { createQueueStore } from './queue.js';
import { createQuestionStore } from './questions.js';
import { createQuotaSnapshotStore } from './quota-snapshots.js';
import { parseJsonColumn } from './json-columns.js';
import { createMessageRepo } from './repo-messages.js';
import { projectStoragePath } from '../project-storage.js';
import { createFolderStore, prepareFolderMigration, projectFolderLocation } from './folders.js';
import { createSessionRepo } from './repo-sessions.js';
import { asConversation, asProject, conversationColumns, conversationFields, projectColumns, projectFields, updateFields } from './repo-columns.js';
import type { ConversationFields, ConversationRecord, ConversationSelect, ProjectFields, ProjectRecord, ProjectSelect } from './records.js';

// projects.path is a compatibility projection of the primary folder for the single-folder UI.
const writePrimaryFolder = `
  DELETE FROM project_folders WHERE project_id = :id AND is_primary = 1 AND :folderPath IS NULL;
  UPDATE project_folders SET is_primary = 1 WHERE id = (
    SELECT id FROM project_folders WHERE project_id = :id ORDER BY position, id LIMIT 1
  ) AND :folderPath IS NULL;
  UPDATE project_folders SET is_primary = 0
  WHERE project_id = :id AND is_primary = 1 AND canonical_path <> :canonicalPath
    AND EXISTS (SELECT 1 FROM project_folders WHERE project_id = :id AND canonical_path = :canonicalPath);
  UPDATE project_folders SET is_primary = 1
  WHERE project_id = :id AND canonical_path = :canonicalPath;
  INSERT INTO project_folders (id, project_id, name, path, canonical_path, position, is_primary)
  SELECT :newFolderId, :id, :folderName, :folderPath, :canonicalPath,
    COALESCE((SELECT MAX(position) + 1 FROM project_folders WHERE project_id = :id), 0), 1
  WHERE :folderPath IS NOT NULL AND EXISTS (SELECT 1 FROM projects WHERE id = :id)
    AND NOT EXISTS (SELECT 1 FROM project_folders WHERE project_id = :id AND canonical_path = :canonicalPath)
  ON CONFLICT(project_id) WHERE is_primary = 1 DO UPDATE SET
    name = excluded.name, path = excluded.path, canonical_path = excluded.canonical_path;
`;

function primaryFolderParams(location: Awaited<ReturnType<typeof projectFolderLocation>>) {
  return {
    newFolderId: crypto.randomUUID(),
    folderPath: location?.path ?? null,
    folderName: location?.name ?? null,
    canonicalPath: location?.canonicalPath ?? null,
  };
}

/** Project input. An external folder is optional. */
export interface NewProject extends ProjectFields {
  name: string;
  path?: string;
  additionalFolders?: readonly string[];
  id?: string;
  createdAt?: number;
  updatedAt?: number;
}

/** Conversation input. A missing title makes the title automatic. */
export interface NewConversation extends ConversationFields {
  id?: string;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Open or create the persistent store. Times are Unix milliseconds, flags are
 * booleans, and records use camelCase keys. Missing records return null.
 */
export async function openStore(
  platform: Platform,
  { dir = '~/.stasiunai', migrations }: { dir?: string; migrations?: Migration[] } = {},
) {
  let folder = dir;
  if (folder === '~' || folder.startsWith('~/')) folder = (await platform.fs.home()) + folder.slice(1);
  if (!folder.startsWith('/')) folder = `./${folder || '.'}`;
  await platform.fs.mkdirp(folder);
  const db = createSqlite(platform, `${folder.replace(/\/+$/, '')}/stasiunai.db`);
  await migrate(db, migrations, () => prepareFolderMigration(platform, db));
  const folders = createFolderStore(platform, db);

  async function getProject(id: string): Promise<ProjectRecord | null> {
    const [row] = await db.query<ProjectSelect>(`SELECT ${projectColumns} FROM projects WHERE id = :id;`, { id });
    return asProject(row);
  }

  async function updateProject(id: string, patch: ProjectFields): Promise<ProjectRecord | null> {
    const { assignments, params } = updateFields(projectFields, patch);
    if (!assignments.length) return getProject(id);
    if (patch.path !== undefined) {
      const location = await projectFolderLocation(platform, patch.path, true);
      const [row] = await db.transaction<ProjectSelect>(`
        ${writePrimaryFolder}
        UPDATE projects SET ${assignments.join(', ')}, updated_at = MAX(updated_at, :updatedAt)
          WHERE id = :id;
        UPDATE projects SET path = COALESCE(
          (SELECT path FROM project_folders WHERE project_id = :id AND is_primary = 1), ''
        ) WHERE id = :id;
        SELECT ${projectColumns} FROM projects WHERE id = :id;`, { ...params, ...primaryFolderParams(location), id, updatedAt: Date.now() });
      return asProject(row);
    }
    const [row] = await db.write<ProjectSelect>(`
      UPDATE projects SET ${assignments.join(', ')}, updated_at = MAX(updated_at, :updatedAt)
      WHERE id = :id RETURNING ${projectColumns};`, { ...params, id, updatedAt: Date.now() });
    return asProject(row);
  }

  async function getConversation(id: string): Promise<ConversationRecord | null> {
    const [row] = await db.query<ConversationSelect>(`SELECT ${conversationColumns} FROM conversations WHERE id = :id;`, { id });
    return asConversation(row);
  }

  return {
    ...folders,
    ...createTurnStore(db),
    ...createChatPullRequestStore(db),
    ...createHandoffStore(db),
    ...createChatMoveStore(db),
    ...createSessionMemoryStore(db),
    ...createWorkspaceStore(db),
    ...createArtifactRetentionStore(db),
    ...createQueueStore(db),
    ...createQuestionStore(db),
    ...createQuotaSnapshotStore(db),
    ...createSessionRepo(db),
    ...createMessageRepo(db),

    async createProject({
      name, path = '', additionalFolders = [], pinned = false, archived = false, defaultAgent = null, defaultModel = null,
      defaultEffort = null, permission = null, worktreePolicy = 'ask', worktreeCarryChanges = false,
      setupCommand = null, id = crypto.randomUUID(), createdAt = Date.now(), updatedAt = createdAt,
    }: NewProject): Promise<ProjectRecord | null> {
      const internalPath = projectStoragePath(await platform.fs.home(), id);
      // Keep the legacy path column in sync even when callers only supply a folder list.
      const [first = '', ...remaining] = path.trim() ? [path, ...additionalFolders] : additionalFolders;
      const location = await projectFolderLocation(platform, first, true);
      const extras = await Promise.all(remaining.map(async (path, index) => {
        const location = await projectFolderLocation(platform, path);
        if (!location) throw new Error('Path folder proyek tidak valid.');
        return { ...location, id: crypto.randomUUID(), position: index + 1 };
      }));
      const [row] = await db.transaction<ProjectSelect>(`
        INSERT INTO projects (id, name, path, internal_path, pinned, archived, default_agent, default_model,
          default_effort, permission, worktree_policy, worktree_carry, setup_command, created_at, updated_at)
        VALUES (:id, :name, COALESCE(:folderPath, ''), :internalPath, :pinned, :archived, :defaultAgent, :defaultModel,
          :defaultEffort, :permission, :worktreePolicy, :worktreeCarryChanges, :setupCommand, :createdAt, :updatedAt)
        ;
        ${writePrimaryFolder}
        INSERT INTO project_folders (id, project_id, name, path, canonical_path, position, is_primary)
        SELECT json_extract(value, '$.id'), :id, json_extract(value, '$.name'),
          json_extract(value, '$.path'), json_extract(value, '$.canonicalPath'),
          json_extract(value, '$.position'), 0 FROM json_each(:extras);
        SELECT ${projectColumns} FROM projects WHERE id = :id;`,
      { ...primaryFolderParams(location), extras: JSON.stringify(extras), id, name, internalPath, pinned, archived, defaultAgent, defaultModel, defaultEffort, permission,
        worktreePolicy, worktreeCarryChanges, setupCommand, createdAt, updatedAt });
      return asProject(row);
    },

    getProject,
    async getChatProject(conversationId: string): Promise<ProjectRecord | null> {
      const [row] = await db.query<ProjectSelect>(`
        SELECT ${projectColumns} FROM projects
        WHERE id = (SELECT project_id FROM conversations WHERE id = :conversationId);`, { conversationId });
      return asProject(row);
    },
    updateProject,

    async listProjects({ archived = null }: { archived?: boolean | null } = {}): Promise<ProjectRecord[]> {
      const rows = await db.query<ProjectSelect>(`SELECT ${projectColumns} FROM projects
        ${archived === null ? '' : 'WHERE archived = :archived'} ORDER BY pinned DESC, name COLLATE NOCASE, id;`,
      archived === null ? {} : { archived });
      return rows.map(row => asProject(row) as ProjectRecord);
    },

    async deleteProject(id: string): Promise<boolean> {
      const rows = await db.write('DELETE FROM projects WHERE id = :id RETURNING id;', { id });
      return rows.length > 0;
    },

    async createConversation({
      projectId = null, folderPath = null, title, pinned = false, archived = false, gitBaseHead = null,
      id = crypto.randomUUID(), createdAt = Date.now(), updatedAt = createdAt,
    }: NewConversation = {}): Promise<ConversationRecord | null> {
      const [row] = await db.transaction<ConversationSelect>(`
        INSERT INTO conversations (id, project_id, title, auto_title, pinned, archived, created_at, updated_at, git_base_head, folder_path)
        VALUES (:id, :projectId, :title, :autoTitle, :pinned, :archived, :createdAt, :updatedAt, :gitBaseHead, :folderPath)
        ON CONFLICT(id) DO NOTHING;
        INSERT INTO conversations_fts (rowid, title)
        SELECT rowid, title FROM conversations WHERE id = :id AND changes() = 1;
        SELECT ${conversationColumns} FROM conversations WHERE id = :id;`,
      { id, projectId, title: title ?? 'Percakapan baru', autoTitle: title === undefined,
        pinned, archived, createdAt, updatedAt, gitBaseHead, folderPath });
      return asConversation(row);
    },

    getConversation,

    async updateConversation(
      id: string, patch: ConversationFields, { sourceBranch }: { sourceBranch?: string | null } = {},
    ): Promise<ConversationRecord | null> {
      const { assignments, params } = updateFields(conversationFields, patch);
      if (!assignments.length) return getConversation(id);
      if (patch.projectId !== undefined || patch.title !== undefined) {
        assignments.push('updated_at = MAX(updated_at, :updatedAt)');
        params.updatedAt = Date.now();
      }
      if (patch.title !== undefined) assignments.push('auto_title = 0');
      const [row] = await db.transaction<ConversationSelect>(`
        UPDATE conversations SET ${assignments.join(', ')}
        WHERE id = :id RETURNING ${conversationColumns};
        ${patch.title === undefined ? '' : `
          UPDATE conversations_fts SET title = :title
          WHERE rowid = (SELECT rowid FROM conversations WHERE id = :id);`}
        ${sourceBranch === undefined ? '' : `
          UPDATE chat_folders SET source_branch = :sourceBranch
          WHERE conversation_id = :id AND legacy = 1 AND mode = 'worktree';`}`,
      { ...params, id, ...(sourceBranch === undefined ? {} : { sourceBranch }) });
      return asConversation(row);
    },

    async chooseConversationFolder(id: string, folderPath: string): Promise<void> {
      await db.transaction(`
        UPDATE conversations SET folder_path = :folderPath WHERE id = :id;
        UPDATE chat_folders SET folder_id = (
          SELECT f.id FROM project_folders f JOIN conversations c ON c.project_id = f.project_id
          WHERE c.id = :id AND f.path = :folderPath
        ) WHERE conversation_id = :id AND origin_path = :folderPath AND legacy = 1;
        DELETE FROM detached_chat_folders WHERE conversation_id = :id AND origin_path = :folderPath;
      `, { id, folderPath });
    },

    async deleteConversation(id: string): Promise<boolean> {
      const rows = await db.transaction(`
        INSERT OR IGNORE INTO workspace_cleanup (path)
        SELECT path FROM conversation_files WHERE conversation_id = :id
          AND NOT EXISTS (SELECT 1 FROM conversation_files AS other
            WHERE other.path = conversation_files.path AND other.conversation_id != :id)
          AND NOT EXISTS (SELECT 1 FROM messages AS other
            WHERE other.conversation_id != :id AND other.role = 'user'
              AND instr(char(10) || replace(other.text, char(13), '') || char(10),
                char(10) || 'Lampiran: ' || conversation_files.path || char(10)) > 0)
        UNION
        SELECT snapshot_path FROM artifacts WHERE conversation_id = :id AND snapshot_path IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM artifacts AS other
            WHERE other.snapshot_path = artifacts.snapshot_path AND other.conversation_id != :id)
          AND NOT EXISTS (SELECT 1 FROM conversation_files AS other
            WHERE other.path = artifacts.snapshot_path AND other.conversation_id != :id);
        DELETE FROM settings WHERE key IN ('memoryMark:' || :id, 'memorySnapshot:' || :id, 'memoryDelivered:' || :id)
          OR instr(key, 'compactContext:' || :id || ':') = 1;
        DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE conversation_id = :id);
        DELETE FROM conversations_fts WHERE rowid = (SELECT rowid FROM conversations WHERE id = :id);
        DELETE FROM conversations WHERE id = :id RETURNING id;`, { id });
      return rows.length > 0;
    },

    /** Pass archived: null to include all conversations. */
    async listConversations(options: ConversationFilter = {}): Promise<ConversationRecord[]> {
      const { clauses, params } = filterConversations(options);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await db.query<ConversationSelect>(`SELECT ${conversationColumns} FROM conversations ${where} ${conversationOrder};`, params);
      return rows.map(row => asConversation(row) as ConversationRecord);
    },

    async searchConversations(query: string, options: ConversationFilter = {}): Promise<ConversationRecord[]> {
      const terms = searchTerms(query);
      if (!terms.length) return [];
      const { clauses, params } = filterConversations(options);
      clauses.push(matchConversations(terms, params));
      const rows = await db.query<ConversationSelect>(`
        SELECT ${conversationColumns} FROM conversations
        WHERE ${clauses.join(' AND ')} ${conversationOrder};`, params);
      return rows.map(row => asConversation(row) as ConversationRecord);
    },

    /** Artifacts registered inside a folder (e.g. a worktree) that have no copy in StasiunAI storage. */
    async countUncopiedArtifacts(conversationId: string, folder: string): Promise<number> {
      const [row] = await db.query<{ count: number }>(`SELECT count(*) AS count FROM artifacts
        WHERE conversation_id = :conversationId AND snapshot_path IS NULL
          AND substr(path, 1, length(:prefix)) = :prefix;`, { conversationId, prefix: `${folder.replace(/\/+$/, '')}/` });
      return Number(row?.count ?? 0);
    },

    /** Stored settings are untrusted JSON: the caller validates the value it reads. Missing or unreadable values return the fallback. */
    async getSetting(key: string, fallback: unknown = null): Promise<unknown> {
      const [row] = await db.query<{ value_json: string }>('SELECT value_json FROM settings WHERE key = :key;', { key });
      if (!row) return fallback;
      const value = parseJsonColumn(row.value_json);
      return value === undefined ? fallback : value;
    },

    /** Store a JSON-serializable value. */
    async setSetting(key: string, value: unknown): Promise<void> {
      const json: string | undefined = JSON.stringify(value);
      if (json === undefined) throw new TypeError('Pengaturan harus berupa nilai JSON.');
      await db.write(`
        INSERT INTO settings (key, value_json) VALUES (:key, :json)
        ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json;`, { key, json });
    },
  };
}
