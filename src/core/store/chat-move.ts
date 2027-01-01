import type { SqliteClient } from './sqlite.js';

/** The move was refused before anything changed; the message is ready for the user. */
export class ChatMoveError extends Error {}

export interface ChatMoveTarget {
  /** `null` detaches the chat from every project. */
  projectId: string | null;
  /** Selected target folders in working order; omitted uses the primary folder or built-in workspace. */
  folderIds?: readonly string[] | null;
  /** Working folder of a chat without a project. */
  folderPath?: string | null;
  /** Execution context that replaces the one stored for retries. */
  cwd: string;
  permission: string;
  remote: boolean;
}

const REASONS: Record<string, string> = {
  chat: 'Chat tidak ditemukan atau sudah diarsipkan.',
  same: 'Chat sudah berada di tujuan ini.',
  project: 'Proyek tujuan tidak ditemukan atau sudah diarsipkan.',
  folder: 'Folder tujuan sudah tidak terhubung ke proyek. Pilih folder lagi.',
  location: 'Pilih folder untuk chat tanpa proyek.',
  busy: 'Tunggu tugas chat ini selesai sebelum memindahkannya.',
  worktree: 'Chat ini masih bekerja di worktree. Kembalikan ke folder asal sebelum memindahkannya.',
};

const allowed = `EXISTS (SELECT 1 FROM move_check WHERE reason = '')`;

export function createChatMoveStore(db: SqliteClient) {
  return {
    /**
     * Move a chat with its folder scope and release everything bound to the old context, all or nothing.
     * Messages, steps, pins and artifacts keep their rows. Files on disk are never touched.
     */
    async moveChat(conversationId: string, target: ChatMoveTarget): Promise<void> {
      const folderIds = target.projectId ? target.folderIds ?? [] : [];
      const [result] = await db.transaction<{ reason: string }>(`
        CREATE TEMP TABLE move_check AS SELECT CASE
          WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE id = :conversationId AND archived = 0) THEN 'chat'
          WHEN EXISTS (SELECT 1 FROM conversations WHERE id = :conversationId AND project_id IS :projectId) THEN 'same'
          WHEN :projectId IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM projects WHERE id = :projectId AND archived = 0) THEN 'project'
          WHEN :projectId IS NULL AND NULLIF(:folderPath, '') IS NULL THEN 'location'
          WHEN EXISTS (SELECT 1 FROM json_each(:folderIds) input WHERE NOT EXISTS (
            SELECT 1 FROM project_folders f WHERE f.id = input.value AND f.project_id = :projectId)) THEN 'folder'
          WHEN EXISTS (SELECT 1 FROM turn_queue
            WHERE conversation_id = :conversationId AND status IN ('queued', 'running')) THEN 'busy'
          WHEN EXISTS (SELECT 1 FROM conversations WHERE id = :conversationId AND NULLIF(worktree_path, '') IS NOT NULL)
            OR EXISTS (SELECT 1 FROM chat_folders WHERE conversation_id = :conversationId AND mode = 'worktree')
            THEN 'worktree'
          ELSE '' END AS reason;
        SELECT reason FROM move_check;

        UPDATE conversations SET project_id = :projectId, folder_path = :folderPath, git_base_head = NULL,
          updated_at = :now WHERE id = :conversationId AND ${allowed};
        -- Replace whatever the location trigger derived with the scope the user confirmed.
        DELETE FROM chat_folders WHERE conversation_id = :conversationId AND ${allowed};
        DELETE FROM detached_chat_folders WHERE conversation_id = :conversationId AND ${allowed};
        INSERT INTO chat_folders (conversation_id, folder_id, origin_path, working_path, mode, position)
        SELECT :conversationId, f.id, f.path, f.path, 'local', row_number() OVER (ORDER BY f.is_primary DESC, input.key) - 1
        FROM json_each(:folderIds) input JOIN project_folders f ON f.id = input.value WHERE ${allowed};
        INSERT INTO chat_folders (conversation_id, folder_id, origin_path, working_path, mode, position, legacy)
        SELECT conversation_id, folder_id, origin_path, working_path, mode, 0, 1 FROM legacy_chat_locations
        WHERE conversation_id = :conversationId AND working_path IS NOT NULL AND ${allowed}
          AND NOT EXISTS (SELECT 1 FROM chat_folders WHERE conversation_id = :conversationId);

        UPDATE agent_sessions SET ended_at = :now
        WHERE conversation_id = :conversationId AND ended_at IS NULL AND ${allowed};
        -- Finished rows are the source of "Coba lagi"; they must not bring back the old folder or grants.
        UPDATE turn_queue SET cwd = :cwd, permission = :permission, remote = :remote,
          network_access = 0, mcp_access = 0, continuation = NULL
        WHERE conversation_id = :conversationId AND ${allowed};
        UPDATE questions SET context_json = json_remove(
          json_set(context_json, '$.cwd', :cwd, '$.permission', :permission, '$.remote', json(:remoteJson)),
          '$.sessionId', '$.additionalDirs', '$.networkAccess', '$.mcpAccess', '$.continuation')
        WHERE conversation_id = :conversationId AND status = 'pending' AND json_valid(context_json) AND ${allowed};
        -- Older messages belong to the previous project, so they are not suggested as memory of the new one.
        INSERT INTO settings (key, value_json)
        SELECT 'memoryMark:' || :conversationId, json_quote(id) FROM (
          SELECT id FROM messages WHERE conversation_id = :conversationId ORDER BY created_at DESC, rowid DESC LIMIT 1
        ) WHERE ${allowed}
        ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json;
        DROP TABLE move_check;`, {
        conversationId, projectId: target.projectId, folderPath: target.projectId ? null : target.folderPath ?? null,
        folderIds: JSON.stringify(folderIds), cwd: target.cwd, permission: target.permission,
        remote: target.remote ? 1 : 0, remoteJson: target.remote ? 'true' : 'false', now: Date.now(),
      });
      const reason = result?.reason;
      if (reason !== '') throw new ChatMoveError(REASONS[reason ?? ''] ?? 'Chat belum berhasil dipindahkan. Coba lagi.');
    },
  };
}
