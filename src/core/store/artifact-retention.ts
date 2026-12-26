import type { SqliteClient } from './sqlite.js';

/**
 * Versions beyond the newest `:keep` of an artifact, never the first one.
 * `referenced` marks copies that something else still points at.
 */
const PRUNABLE = `
  WITH ranked AS (
    SELECT id, conversation_id, snapshot_path,
      row_number() OVER (PARTITION BY conversation_id, artifact_key ORDER BY version DESC) AS newest,
      row_number() OVER (PARTITION BY conversation_id, artifact_key ORDER BY version) AS oldest
    FROM artifacts WHERE artifact_key IS NOT NULL
  ), pruned AS MATERIALIZED (
    SELECT id, conversation_id, snapshot_path FROM ranked
    WHERE newest > :keep AND oldest > 1 AND (:conversationId IS NULL OR conversation_id = :conversationId)
  ), mentions AS MATERIALIZED (
    SELECT conversation_id, text FROM messages WHERE instr(text, '/.stasiunai/artifacts/') > 0
  ), candidates AS (
    SELECT id, snapshot_path, snapshot_path IS NOT NULL AND (
      EXISTS (SELECT 1 FROM artifacts AS other
        WHERE (other.snapshot_path = pruned.snapshot_path OR other.path = pruned.snapshot_path)
          AND other.id NOT IN (SELECT id FROM pruned))
      OR EXISTS (SELECT 1 FROM conversation_files AS file
        WHERE file.path = pruned.snapshot_path AND file.conversation_id != pruned.conversation_id)
      OR EXISTS (SELECT 1 FROM mentions
        WHERE mentions.conversation_id != pruned.conversation_id AND instr(mentions.text, pruned.snapshot_path) > 0)
    ) AS referenced
    FROM pruned
  )`;

export interface PrunableVersion {
  /** The stored copy that would be deleted; null when the version frees no file. */
  removablePath: string | null;
}

export function createArtifactRetentionStore(db: SqliteClient) {
  return {
    listPrunableVersions(keep: number): Promise<PrunableVersion[]> {
      return db.query<PrunableVersion>(`${PRUNABLE}
        SELECT CASE WHEN referenced THEN NULL ELSE snapshot_path END AS removablePath FROM candidates;`,
      { keep, conversationId: null });
    },

    /** Drop old version rows and queue their unreferenced copies for deletion. Returns the number of rows. */
    async pruneArtifactVersions(keep: number, conversationId: string | null = null): Promise<number> {
      const [row] = await db.transaction<{ count: number }>(`
        CREATE TEMP TABLE retention AS ${PRUNABLE} SELECT id, snapshot_path, referenced FROM candidates;
        INSERT OR IGNORE INTO workspace_cleanup (path)
          SELECT snapshot_path FROM retention WHERE snapshot_path IS NOT NULL AND NOT referenced;
        DELETE FROM artifacts WHERE id IN (SELECT id FROM retention);
        SELECT count(*) AS count FROM retention;`, { keep, conversationId });
      return Number(row?.count ?? 0);
    },
  };
}
