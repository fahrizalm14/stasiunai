/** @typedef {ReturnType<typeof import('./sqlite.js').createSqlite>} Sqlite */
/** @typedef {{id: string, seq: number, conversationId: string, kind: 'fact'|'correction'|'apply', targetId: string|null,
 *   text: string, status: 'pending'|'active', origin: 'auto'|'manual', suggestedScope: 'project'|'global'|null,
 *   createdAt: number}} SessionMemoryRow */

const columns = `id, rowid AS seq, conversation_id AS conversationId, kind, target_id AS targetId, text, status,
  origin, suggested_scope AS suggestedScope, created_at AS createdAt`;

/** Append-only session memory log (see migration 004). @param {Sqlite} db */
export function createSessionMemoryStore(db) {
  return {
    /** @param {Partial<SessionMemoryRow> & { conversationId: string, text: string }} input @returns {Promise<SessionMemoryRow>} */
    async addSessionMemory({
      conversationId, text, kind = 'fact', targetId = null, status = 'active', origin = 'manual',
      suggestedScope = null, id = crypto.randomUUID(), createdAt = Date.now(),
    }) {
      const [row] = await db.write(`
        INSERT INTO session_memories (id, conversation_id, kind, target_id, text, status, origin, suggested_scope, created_at)
        VALUES (:id, :conversationId, :kind, :targetId, :text, :status, :origin, :suggestedScope, :createdAt)
        RETURNING ${columns};`, { id, conversationId, kind, targetId, text, status, origin, suggestedScope, createdAt });
      return row;
    },

    /** Oldest first (append order). @param {string} conversationId @returns {Promise<SessionMemoryRow[]>} */
    listSessionMemories(conversationId) {
      return db.query(`SELECT ${columns} FROM session_memories WHERE conversation_id = :conversationId
        ORDER BY rowid;`, { conversationId });
    },

    /** Only pending rows can be removed in place: they were never sent to an agent. @param {string} id */
    async deletePendingSessionMemory(id) {
      const rows = await db.write(`DELETE FROM session_memories WHERE id = :id AND status = 'pending' RETURNING id;`, { id });
      return rows.length > 0;
    },
  };
}
