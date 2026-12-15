/** @param {ReturnType<typeof import('./sqlite.js').createSqlite>} db */
export function createWorkspaceStore(db) {
  return {
    listArtifactVersions(conversationId) {
      return db.query(`
        SELECT artifact_key AS key, path, kind, project_id AS projectId,
          version, snapshot_path AS snapshotPath, digest
        FROM artifacts WHERE conversation_id = :conversationId AND artifact_key IS NOT NULL
        ORDER BY version;`, { conversationId });
    },

    async addArtifactVersion({ conversationId, key, path, kind, projectId, snapshotPath, digest }) {
      const [row] = await db.transaction(`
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

    addConversationFile(conversationId, path) {
      return db.transaction(`
        INSERT OR IGNORE INTO conversation_files (conversation_id, path)
        SELECT :conversationId, :path WHERE EXISTS (SELECT 1 FROM conversations WHERE id = :conversationId);
        DELETE FROM workspace_cleanup WHERE path = :path
          AND EXISTS (SELECT 1 FROM conversation_files WHERE path = :path);`, { conversationId, path });
    },

    listWorkspaceCleanup() { return db.query('SELECT path FROM workspace_cleanup ORDER BY path;'); },
    async isWorkspaceCleanupPending(path) {
      const [row] = await db.query('SELECT path FROM workspace_cleanup WHERE path = :path;', { path });
      return Boolean(row);
    },
    finishWorkspaceCleanup(path) { return db.write('DELETE FROM workspace_cleanup WHERE path = :path;', { path }); },

    async getAgentContext(conversationId, agent, sessionId) {
      const [row] = await db.query(`
        SELECT instruction_version AS instructionVersion, memory_snapshot AS snapshot, delivered
        FROM agent_context WHERE conversation_id = :conversationId AND agent = :agent AND session_id = :sessionId;`,
      { conversationId, agent, sessionId });
      return row ?? null;
    },

    saveAgentContext({ conversationId, agent, sessionId, instructionVersion, snapshot, delivered }) {
      return db.write(`
        INSERT INTO agent_context VALUES (:conversationId, :agent, :sessionId, :instructionVersion, :snapshot, :delivered)
        ON CONFLICT (conversation_id, agent, session_id) DO UPDATE SET
          instruction_version = excluded.instruction_version, memory_snapshot = excluded.memory_snapshot,
          delivered = excluded.delivered WHERE excluded.delivered >= agent_context.delivered;`,
      { conversationId, agent, sessionId, instructionVersion, snapshot, delivered });
    },
  };
}
