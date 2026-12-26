import type { SqliteClient } from './sqlite.js';
import { asMessage, messageColumns, messageFields, updateFields, type MessageSelect } from './repo-columns.js';
import type { MessageFields, MessageInput, MessageRecord } from './records.js';

/** Message reads and writes for a chat. Steps and usage are stored as JSON and read back tolerantly. */
export function createMessageRepo(db: SqliteClient) {
  async function getMessage(id: string): Promise<MessageRecord | null> {
    const [row] = await db.query<MessageSelect>(`SELECT ${messageColumns} FROM messages WHERE id = :id;`, { id });
    return asMessage(row);
  }

  return {
    async addMessage({
      conversationId, role, agentSessionId = null, agent = null, model = null, effort = null,
      text = '', steps = [], usage = null, status = 'done', id = crypto.randomUUID(), createdAt = Date.now(),
    }: MessageInput): Promise<MessageRecord | null> {
      const [row] = await db.transaction<MessageSelect>(`
        UPDATE conversations SET updated_at = MAX(updated_at, :createdAt) WHERE id = :conversationId;
        INSERT INTO messages (id, conversation_id, agent_session_id, role, agent, model, effort,
          text, steps_json, usage_json, status, created_at)
        VALUES (:id, :conversationId, :agentSessionId, :role, :agent, :model, :effort,
          :text, :stepsJson, :usageJson, :status, :createdAt)
        RETURNING ${messageColumns};
        INSERT INTO messages_fts (rowid, text) SELECT rowid, text FROM messages WHERE id = :id;`, {
        id, conversationId, agentSessionId, role, agent, model, effort, text,
        stepsJson: steps === null ? null : JSON.stringify(steps),
        usageJson: usage === null ? null : JSON.stringify(usage),
        status, createdAt,
      });
      return asMessage(row);
    },

    getMessage,

    async listMessages(conversationId: string, { includeCodexSessionId = false }: { includeCodexSessionId?: boolean } = {}): Promise<MessageRecord[]> {
      const codexSessionColumn = includeCodexSessionId
        ? `, (SELECT session_id FROM agent_sessions WHERE id = messages.agent_session_id
              AND conversation_id = messages.conversation_id AND agent = 'codex') AS codexSessionId`
        : '';
      const rows = await db.query<MessageSelect & { codexSessionId?: string | null }>(`
        SELECT ${messageColumns}${codexSessionColumn} FROM messages WHERE conversation_id = :conversationId
        ORDER BY created_at, rowid;`, { conversationId });
      return rows.map(row => asMessage(row) as MessageRecord);
    },

    /** Remove only this prompt, preserving retry data and other outcomes. */
    async dismissNetworkIssue(id: string): Promise<void> {
      await db.transaction(`
        UPDATE messages SET meta_json = json_remove(meta_json, '$.networkIssue')
        WHERE id = :id AND meta_json IS NOT NULL;`, { id });
    },

    /** Remove only the Plan MCP prompt. */
    async dismissMcpIssue(id: string): Promise<void> {
      await db.transaction(`
        UPDATE messages SET meta_json = json_remove(meta_json, '$.mcpIssue')
        WHERE id = :id AND meta_json IS NOT NULL;`, { id });
    },

    async updateMessage(id: string, { steps, usage, meta, ...patch }: MessageFields): Promise<MessageRecord | null> {
      const { assignments, params } = updateFields(messageFields, {
        ...patch,
        stepsJson: steps === null ? null : JSON.stringify(steps),
        usageJson: usage === null ? null : JSON.stringify(usage),
        metaJson: meta === undefined ? undefined : meta === null ? null : JSON.stringify(meta),
      });
      if (!assignments.length) return getMessage(id);
      const [row] = await db.transaction<MessageSelect>(`
        UPDATE conversations SET updated_at = MAX(updated_at, :updatedAt)
        WHERE id = (SELECT conversation_id FROM messages WHERE id = :id);
        UPDATE messages SET ${assignments.join(', ')} WHERE id = :id RETURNING ${messageColumns};
        ${patch.text === undefined ? '' : `
          UPDATE messages_fts SET text = :text WHERE rowid = (SELECT rowid FROM messages WHERE id = :id);`}`,
      { ...params, id, updatedAt: Date.now() });
      return asMessage(row);
    },

    async deleteMessage(id: string): Promise<boolean> {
      const rows = await db.transaction(`
        DELETE FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id = :id);
        DELETE FROM messages WHERE id = :id RETURNING id;`, { id });
      return rows.length > 0;
    },
  };
}
