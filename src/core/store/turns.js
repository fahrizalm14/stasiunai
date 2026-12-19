/** @typedef {ReturnType<typeof import('./sqlite.js').createSqlite>} Sqlite */
/** @typedef {{conversationId: string, agent: string, model?: string, effort?: string,
 *   remote?: boolean, prompt: string, files?: string[], queueId?: string | null, managedArtifacts?: boolean}} TurnInput */
/** @typedef {{text: string, answerOffset?: number, steps: object[], usage: object | null, status: string,
 *   meta?: object | null}} TurnOutput */

const needsTitle = `id = :conversationId AND auto_title = 1 AND NOT EXISTS (
  SELECT 1 FROM messages WHERE conversation_id = :conversationId AND role = 'user'
)`;

/** @param {Sqlite} db */
export function createTurnStore(db) {
  return {
    /** Claim or settle a memory proposal without replacing other turn metadata. */
    async setMemoryActionStatus(conversationId, id, from, to) {
      const [row] = await db.transaction(`
        UPDATE messages SET meta_json = json_set(meta_json, '$.memoryAction.status', :to)
        WHERE id = :id AND conversation_id = :conversationId AND role = 'assistant' AND status = 'done'
          AND json_extract(meta_json, '$.memoryAction.status') = :from
        RETURNING json_extract(meta_json, '$.memoryAction') AS action;`, { conversationId, id, from, to });
      return row ? JSON.parse(row.action) : null;
    },

    /** @param {TurnInput} input */
    async insertTurn({ conversationId, agent, model = null, effort = null, prompt, files = [], queueId = null, managedArtifacts = false }) {
      const userMessageId = crypto.randomUUID();
      const assistantMessageId = crypto.randomUUID();
      const createdAt = Date.now();
      const cleanPrompt = prompt.replace(/\s+/g, ' ').trim();
      const title = cleanPrompt ? Array.from(cleanPrompt).slice(0, 240).join('') : 'Percakapan baru';
      // A queued turn is claimed in the same transaction that records it, so it can start only once.
      const claimed = `(:queueId IS NULL OR EXISTS (SELECT 1 FROM turn_queue
        WHERE id = :queueId AND assistant_message_id = :assistantMessageId))`;
      const [row] = await db.transaction(`
        UPDATE turn_queue SET status = 'running', started_at = :createdAt, assistant_message_id = :assistantMessageId
        WHERE id = :queueId AND status = 'queued';
        UPDATE conversations_fts SET title = :title
        WHERE rowid = (SELECT rowid FROM conversations WHERE ${needsTitle}) AND ${claimed};
        UPDATE conversations SET title = :title, auto_title = 0 WHERE ${needsTitle} AND ${claimed};
        UPDATE conversations SET updated_at = MAX(updated_at, :createdAt) WHERE id = :conversationId AND ${claimed};

        INSERT INTO messages (id, conversation_id, role, text, created_at)
        SELECT :userMessageId, :conversationId, 'user', :prompt, :createdAt WHERE ${claimed};
        INSERT INTO messages (id, conversation_id, agent_session_id, role, agent, model, effort, status, created_at, meta_json)
        SELECT :assistantMessageId, :conversationId, (
          SELECT id FROM agent_sessions WHERE conversation_id = :conversationId AND agent = :agent AND ended_at IS NULL
          ORDER BY started_at DESC, rowid DESC LIMIT 1
        ), 'assistant', :agent, :model, :effort, 'streaming', :createdAt, :meta WHERE ${claimed};
        INSERT INTO messages_fts (rowid, text)
        SELECT rowid, text FROM messages WHERE id IN (:userMessageId, :assistantMessageId);
        INSERT OR IGNORE INTO conversation_files (conversation_id, path)
        SELECT :conversationId, value FROM json_each(:files) WHERE ${claimed};
        DELETE FROM workspace_cleanup WHERE path IN (SELECT value FROM json_each(:files)) AND ${claimed};

        SELECT c.title, c.updated_at AS updatedAt, s.session_id AS sessionId
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
        LEFT JOIN agent_sessions s ON s.id = m.agent_session_id
        WHERE m.id = :assistantMessageId;`,
      { conversationId, agent, model, effort, prompt, title, userMessageId, assistantMessageId, createdAt,
        files: JSON.stringify(files), queueId, meta: managedArtifacts ? JSON.stringify({ managedArtifacts }) : null });
      if (!row) throw Object.assign(new Error('Pesan antrean sudah dijalankan atau dibatalkan.'), { code: 'EQUEUE' });
      return { ...row, sessionId: row.sessionId ?? undefined, userMessageId, assistantMessageId, createdAt };
    },

    /**
     * @param {TurnInput & {assistantMessageId: string}} turn
     * @param {TurnOutput} output
     * @param {string | null} newSessionId
     */
    async saveTurn({ conversationId, assistantMessageId, agent, model = null, effort = null, remote },
      { text, answerOffset = null, steps, usage, status, meta = null }, newSessionId) {
      const now = Date.now();
      await db.transaction(`
        ${newSessionId === null ? '' : `
          INSERT INTO agent_sessions (id, conversation_id, agent, session_id, model, effort, remote, started_at)
          SELECT :id, :conversationId, :agent, :sessionId, :model, :effort, coalesce(:remote, 0), :now
          WHERE EXISTS (SELECT 1 FROM messages WHERE id = :assistantMessageId)
          ON CONFLICT (conversation_id, agent, session_id) DO UPDATE SET
            model = coalesce(:model, agent_sessions.model),
            effort = coalesce(:effort, agent_sessions.effort),
            remote = coalesce(:remote, agent_sessions.remote);
          UPDATE messages SET agent_session_id = (
            SELECT id FROM agent_sessions WHERE conversation_id = :conversationId
              AND agent = :agent AND session_id = :sessionId
          ) WHERE id = :assistantMessageId;`}
        UPDATE messages_fts SET text = :text WHERE rowid = (
          SELECT rowid FROM messages WHERE id = :assistantMessageId AND text IS NOT :text
        );
        UPDATE messages SET text = :text, answer_offset = :answerOffset, steps_json = :steps, usage_json = :usage, status = :status,
          meta_json = coalesce(:meta, meta_json)
        WHERE id = :assistantMessageId;
        UPDATE conversations SET updated_at = MAX(updated_at, :now) WHERE id = :conversationId;`,
      { assistantMessageId, conversationId, text, answerOffset, steps: JSON.stringify(steps),
        usage: usage === null ? null : JSON.stringify(usage), status, now, meta: meta === null ? null : JSON.stringify(meta),
        ...(newSessionId === null ? {} : {
          id: crypto.randomUUID(), agent, sessionId: newSessionId, model, effort, remote: remote ?? null,
        }) });
    },
  };
}
