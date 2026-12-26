import type { SqliteClient } from './sqlite.js';

/** One artifact version row as read for the artifact list. */
export interface ArtifactVersionRow {
  key: string;
  path: string;
  kind: string;
  projectId: string | null;
  version: number;
  snapshotPath: string | null;
  digest: string | null;
}

export interface ArtifactVersionInput {
  conversationId: string;
  key: string;
  path: string;
  kind: string;
  projectId: string | null;
  snapshotPath: string | null;
  digest: string | null;
}

export interface AgentContextInput {
  conversationId: string;
  agent: string;
  sessionId: string;
  instructionVersion: number;
  snapshot: string | null;
  delivered: number;
}

export interface AgentContextRecord {
  instructionVersion: number;
  snapshot: string | null;
  delivered: number;
}

export function createWorkspaceStore(db: SqliteClient) {
  return {
    listArtifactVersions(conversationId: string): Promise<ArtifactVersionRow[]> {
      return db.query<ArtifactVersionRow>(`
        SELECT artifact_key AS key, path, kind, project_id AS projectId,
          version, snapshot_path AS snapshotPath, digest
        FROM artifacts WHERE conversation_id = :conversationId AND artifact_key IS NOT NULL
        ORDER BY version;`, { conversationId });
    },

    async addArtifactVersion({ conversationId, key, path, kind, projectId, snapshotPath, digest }: ArtifactVersionInput): Promise<number | null> {
      const [row] = await db.transaction<{ version: number }>(`
        INSERT INTO artifacts (id, conversation_id, artifact_key, path, kind, project_id,
          snapshot_path, digest, version, created_at)
        SELECT :id, :conversationId, :key, :path, :kind, :projectId, :snapshotPath, :digest,
          coalesce((SELECT max(version) FROM artifacts
            WHERE conversation_id = :conversationId AND artifact_key = :key), 0) + 1, :now
        WHERE EXISTS (SELECT 1 FROM conversations WHERE id = :conversationId)
          AND :digest IS NOT (SELECT digest FROM artifacts WHERE conversation_id = :conversationId
            AND artifact_key = :key ORDER BY version DESC LIMIT 1)
        RETURNING version;`,
      { id: crypto.randomUUID(), conversationId, key, path, kind, projectId, snapshotPath, digest, now: Date.now() });
      return row?.version ?? null;
    },

    addConversationFile(conversationId: string, path: string) {
      return db.transaction(`
        INSERT OR IGNORE INTO conversation_files (conversation_id, path)
        SELECT :conversationId, :path WHERE EXISTS (SELECT 1 FROM conversations WHERE id = :conversationId);
        DELETE FROM workspace_cleanup WHERE path = :path
          AND EXISTS (SELECT 1 FROM conversation_files WHERE path = :path);`, { conversationId, path });
    },

    listWorkspaceCleanup() { return db.query<{ path: string }>('SELECT path FROM workspace_cleanup ORDER BY path;'); },
    async isWorkspaceCleanupPending(path: string): Promise<boolean> {
      const [row] = await db.query('SELECT path FROM workspace_cleanup WHERE path = :path;', { path });
      return Boolean(row);
    },
    finishWorkspaceCleanup(path: string) { return db.write('DELETE FROM workspace_cleanup WHERE path = :path;', { path }); },

    async getAgentContext(conversationId: string, agent: string, sessionId: string): Promise<AgentContextRecord | null> {
      const [row] = await db.query<AgentContextRecord>(`
        SELECT instruction_version AS instructionVersion, memory_snapshot AS snapshot, delivered
        FROM agent_context WHERE conversation_id = :conversationId AND agent = :agent AND session_id = :sessionId;`,
      { conversationId, agent, sessionId });
      return row ?? null;
    },

    saveAgentContext({ conversationId, agent, sessionId, instructionVersion, snapshot, delivered }: AgentContextInput) {
      return db.write(`
        INSERT INTO agent_context VALUES (:conversationId, :agent, :sessionId, :instructionVersion, :snapshot, :delivered)
        ON CONFLICT (conversation_id, agent, session_id) DO UPDATE SET
          instruction_version = excluded.instruction_version, memory_snapshot = excluded.memory_snapshot,
          delivered = excluded.delivered WHERE excluded.delivered >= agent_context.delivered;`,
      { conversationId, agent, sessionId, instructionVersion, snapshot, delivered });
    },
  };
}
