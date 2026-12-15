/** @typedef {ReturnType<typeof import('./sqlite.js').createSqlite>} Sqlite */
/** @typedef {{conversationId: string, agent: string, model?: string, effort?: string,
 *   remote?: boolean, prompt: string, files?: string[]}} TurnInput */
/** @typedef {{text: string, answerOffset?: number, steps: object[], usage: object | null, status: string}} TurnOutput */

const needsTitle = `id = :conversationId AND auto_title = 1 AND NOT EXISTS (
  SELECT 1 FROM messages WHERE conversation_id = :conversationId AND role = 'user'
)`;

/** @param {Sqlite} db */
export function createTurnStore(db) {
  return {
    /** @param {TurnInput} input */
    async insertTurn({ conversationId, agent, model = null, effort = null, prompt, files = [] }) {
      const userMessageId = crypto.randomUUID();
      const assistantMessageId = crypto.randomUUID();
      const createdAt = Date.now();
      const cleanPrompt = prompt.replace(/\s+/g, ' ').trim();
      const title = cleanPrompt ? Array.from(cleanPrompt).slice(0, 240).join('') : 'Percakapan baru';
      const [row] = await db.transaction(`
        UPDATE conversations_fts SET title = :title
        WHERE rowid = (SELECT rowid FROM conversations WHERE ${needsTitle});
        UPDATE conversations SET title = :title, auto_title = 0 WHERE ${needsTitle};
        UPDATE conversations SET updated_at = MAX(updated_at, :createdAt) WHERE id = :conversationId;

        INSERT INTO messages (id, conversation_id, role, text, created_at)
        VALUES (:userMessageId, :conversationId, 'user', :prompt, :createdAt);
        INSERT INTO messages (id, conversation_id, agent_session_id, role, agent, model, effort, status, created_at)
        VALUES (:assistantMessageId, :conversationId, (
          SELECT id FROM agent_sessions WHERE conversation_id = :conversationId AND agent = :agent
          ORDER BY started_at DESC, rowid DESC LIMIT 1
        ), 'assistant', :agent, :model, :effort, 'streaming', :createdAt);
        INSERT INTO messages_fts (rowid, text)
        SELECT rowid, text FROM messages WHERE id IN (:userMessageId, :assistantMessageId);
        INSERT OR IGNORE INTO conversation_files (conversation_id, path)
        SELECT :conversationId, value FROM json_each(:files);
        DELETE FROM workspace_cleanup WHERE path IN (SELECT value FROM json_each(:files));

        SELECT c.title, c.updated_at AS updatedAt, s.session_id AS sessionId
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
        LEFT JOIN agent_sessions s ON s.id = m.agent_session_id
        WHERE m.id = :assistantMessageId;`,
      { conversationId, agent, model, effort, prompt, title, userMessageId, assistantMessageId, createdAt, files: JSON.stringify(files) });
      return { ...row, sessionId: row.sessionId ?? undefined, userMessageId, assistantMessageId, createdAt };
    },

    /**
     * @param {TurnInput & {assistantMessageId: string}} turn
     * @param {TurnOutput} output
     * @param {string | null} newSessionId
     */
    async saveTurn({ conversationId, assistantMessageId, agent, model = null, effort = null, remote },
      { text, answerOffset = null, steps, usage, status }, newSessionId) {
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
        UPDATE messages SET text = :text, answer_offset = :answerOffset, steps_json = :steps, usage_json = :usage, status = :status
        WHERE id = :assistantMessageId;
        UPDATE conversations SET updated_at = MAX(updated_at, :now) WHERE id = :conversationId;`,
      { assistantMessageId, conversationId, text, answerOffset, steps: JSON.stringify(steps),
        usage: usage === null ? null : JSON.stringify(usage), status, now,
        ...(newSessionId === null ? {} : {
          id: crypto.randomUUID(), agent, sessionId: newSessionId, model, effort, remote: remote ?? null,
        }) });
    },
  };
}
