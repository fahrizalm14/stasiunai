import { replaceSteps, stepsOutputBytes } from './message-steps.js';
import type { SqliteClient } from './sqlite.js';
import { asMessage, messageColumns, messageFields, updateFields, type MessageSelect } from './repo-columns.js';
import type { MessageFields, MessageInput, MessageRecord } from './records.js';

const HISTORY_BATCH_BYTES = 4 * 1024 * 1024;

/** Message reads and writes for a chat. Steps have their own rows; steps and usage are JSON and read back tolerantly. */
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
          text, usage_json, status, created_at)
        VALUES (:id, :conversationId, :agentSessionId, :role, :agent, :model, :effort,
          :text, :usageJson, :status, :createdAt);
        ${replaceSteps('id', 'stepsJson')}
        INSERT INTO messages_fts (rowid, text) SELECT rowid, text FROM messages WHERE id = :id;
        SELECT ${messageColumns} FROM messages WHERE id = :id;`, {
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
      // Capture IDs and order once. Inserts and edits during later reads cannot shift batch boundaries.
      // Budget for JSON escaping and leave room for the shell's outer JSON and the remaining columns.
      const entries = await db.query<{ id: string; bytes: number }>(`
        SELECT id, 512 + length(CAST(json_quote(text) AS BLOB))
          + ${stepsOutputBytes}
          + length(CAST(json_quote(usage_json) AS BLOB))
          + length(CAST(json_quote(meta_json) AS BLOB)) AS bytes
        FROM messages WHERE conversation_id = :conversationId
        ORDER BY created_at, rowid;`, { conversationId });
      const messages: MessageRecord[] = [];

      async function readBatch(ids: string[]): Promise<void> {
        try {
          const rows = await db.query<MessageSelect & { codexSessionId?: string | null }>(`
            SELECT ${messageColumns}${codexSessionColumn} FROM messages
            JOIN (SELECT key AS batchOrder, value AS messageId FROM json_each(:ids)) AS batch
              ON messages.id = batch.messageId
            WHERE conversation_id = :conversationId ORDER BY batch.batchOrder;`, { conversationId, ids: JSON.stringify(ids) });
          for (const row of rows) messages.push(asMessage(row) as MessageRecord);
        } catch (error) {
          // JSON escaping and edits can make a group larger than its stored size estimate.
          if (ids.length < 2 || !(error instanceof Error) || error.message !== 'Keluaran SQLite terpotong.') throw error;
          const middle = Math.floor(ids.length / 2);
          await readBatch(ids.slice(0, middle));
          await readBatch(ids.slice(middle));
        }
      }

      let batch: string[] = [];
      let bytes = 0;
      for (const entry of entries) {
        if (batch.length && bytes + entry.bytes > HISTORY_BATCH_BYTES) {
          await readBatch(batch);
          batch = [];
          bytes = 0;
        }
        batch.push(entry.id);
        bytes += entry.bytes;
      }
      if (batch.length) await readBatch(batch);
      return messages;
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
        usageJson: usage === null ? null : JSON.stringify(usage),
        metaJson: meta === undefined ? undefined : meta === null ? null : JSON.stringify(meta),
      });
      if (steps !== undefined) params.stepsJson = steps === null ? null : JSON.stringify(steps);
      if (!assignments.length && steps === undefined) return getMessage(id);
      const [row] = await db.transaction<MessageSelect>(`
        UPDATE conversations SET updated_at = MAX(updated_at, :updatedAt)
        WHERE id = (SELECT conversation_id FROM messages WHERE id = :id);
        ${assignments.length ? `UPDATE messages SET ${assignments.join(', ')} WHERE id = :id;` : ''}
        ${steps === undefined ? '' : replaceSteps('id', 'stepsJson')}
        ${patch.text === undefined ? '' : `
          UPDATE messages_fts SET text = :text WHERE rowid = (SELECT rowid FROM messages WHERE id = :id);`}
        SELECT ${messageColumns} FROM messages WHERE id = :id;`,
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
