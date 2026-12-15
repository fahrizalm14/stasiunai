/** @typedef {ReturnType<typeof import('./sqlite.js').createSqlite>} Sqlite */
/** @typedef {{id: string, conversationId: string, kind: 'switch'|'return', fromAgent: string|null,
 *   toAgent: string, toModel: string|null, summary: string, uptoMessageId: string, createdAt: number}} Handoff */

const columns = `id, conversation_id AS conversationId, kind, from_agent AS fromAgent, to_agent AS toAgent,
  to_model AS toModel, summary, upto_message_id AS uptoMessageId, created_at AS createdAt`;

/** @param {Sqlite} db */
export function createHandoffStore(db) {
  return {
    /** @param {Omit<Handoff, 'id'|'createdAt'> & {id?: string, createdAt?: number, reusable?: boolean}} input */
    async addHandoff({
      conversationId, kind, fromAgent = null, toAgent, toModel = null, summary, uptoMessageId,
      id = crypto.randomUUID(), createdAt = Date.now(), reusable = true,
    }) {
      const [row] = await db.write(`
        INSERT INTO handoffs (id, conversation_id, kind, from_agent, to_agent, to_model, summary, upto_message_id, created_at, reusable)
        VALUES (:id, :conversationId, :kind, :fromAgent, :toAgent, :toModel, :summary, :uptoMessageId, :createdAt, :reusable)
        RETURNING ${columns};`, { id, conversationId, kind, fromAgent, toAgent, toModel, summary, uptoMessageId, createdAt, reusable });
      return row;
    },

    /** Newest first. @param {string} conversationId */
    listHandoffs(conversationId) {
      return db.query(`SELECT ${columns} FROM handoffs WHERE conversation_id = :conversationId
        ORDER BY created_at DESC, rowid DESC;`, { conversationId });
    },

    /** @param {string} conversationId @param {Handoff['kind']|null} [kind] @param {{reusableOnly?: boolean}} [options] */
    async getLatestHandoff(conversationId, kind = null, { reusableOnly = false } = {}) {
      const [row] = await db.query(`SELECT ${columns} FROM handoffs WHERE conversation_id = :conversationId
        AND (:kind IS NULL OR kind = :kind) AND (:reusableOnly = 0 OR reusable = 1)
        ORDER BY created_at DESC, rowid DESC LIMIT 1;`, { conversationId, kind, reusableOnly });
      return row ?? null;
    },
  };
}
