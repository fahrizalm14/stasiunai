import type { SqliteClient } from './sqlite.js';
import { isRecord, optionalNumber, optionalString, parseJsonColumn } from './json-columns.js';
import { asAgentSession, sessionColumns, sessionFields, updateFields } from './repo-columns.js';
import type { AgentSessionRecord, AgentSessionSelect, CompactionRecord, SessionInput } from './records.js';

export interface ImportedMessage {
  role: 'user' | 'assistant';
  text: string;
}

/** Read a stored compaction packet. Fields with the wrong type read as missing. */
function compactionOf(agent: string, packet: Record<string, unknown>): CompactionRecord {
  return {
    agent,
    lastMessageId: optionalString(packet.lastMessageId),
    summary: optionalString(packet.summary),
    createdAt: optionalNumber(packet.createdAt),
    body: optionalString(packet.body),
    uptoMessageId: optionalString(packet.uptoMessageId),
  };
}

/** Agent session and compaction reads and writes for a chat. */
export function createSessionRepo(db: SqliteClient) {
  return {
    async saveAgentSession(input: SessionInput) {
      const {
        conversationId, agent, sessionId, model = null, effort = null, remote = false,
        id = crypto.randomUUID(), startedAt = Date.now(), endedAt = null,
      } = input;
      const { assignments } = updateFields(sessionFields, input);
      const [row] = await db.write<AgentSessionSelect>(`
        INSERT INTO agent_sessions (id, conversation_id, agent, session_id, model, effort, remote, started_at, ended_at)
        VALUES (:id, :conversationId, :agent, :sessionId, :model, :effort, :remote, :startedAt, :endedAt)
        ON CONFLICT (conversation_id, agent, session_id) DO UPDATE SET ${assignments.join(', ') || 'id = agent_sessions.id'}
        RETURNING ${sessionColumns};`, { id, conversationId, agent, sessionId, model, effort, remote, startedAt, endedAt });
      return asAgentSession(row);
    },

    /**
     * Attach a CLI session to a chat: its id, folder, title, and history, in one transaction.
     * Imported history is plain text and always precedes the chat's own messages.
     */
    async importAgentSession({ conversationId, agent, sessionId, folderPath, title = '', messages }: {
      conversationId: string; agent: string; sessionId: string; folderPath: string; title?: string;
      messages: ImportedMessage[];
    }) {
      const now = Date.now();
      const rows = messages.map((message, index) => ({
        id: crypto.randomUUID(), role: message.role, text: message.text,
        createdAt: now - (messages.length - index) * 1000,
      }));
      const [row] = await db.transaction<AgentSessionSelect>(`
        INSERT INTO agent_sessions (id, conversation_id, agent, session_id, model, effort, remote, started_at, ended_at)
        VALUES (:sessionRowId, :conversationId, :agent, :sessionId, NULL, NULL, 0, :now, NULL)
        ON CONFLICT (conversation_id, agent, session_id) DO UPDATE SET ended_at = NULL;
        UPDATE conversations SET folder_path = :folderPath, updated_at = MAX(updated_at, :now),
          title = CASE WHEN :title <> '' AND auto_title = 1 THEN :title ELSE title END,
          auto_title = CASE WHEN :title <> '' AND auto_title = 1 THEN 0 ELSE auto_title END
        WHERE id = :conversationId;
        INSERT INTO messages (id, conversation_id, agent_session_id, role, agent, text, status, created_at)
        SELECT json_extract(value, '$.id'), :conversationId,
          CASE WHEN json_extract(value, '$.role') = 'assistant' THEN (
            SELECT id FROM agent_sessions WHERE conversation_id = :conversationId AND agent = :agent AND session_id = :sessionId
          ) END,
          json_extract(value, '$.role'),
          CASE WHEN json_extract(value, '$.role') = 'assistant' THEN :agent END,
          json_extract(value, '$.text'), 'done', json_extract(value, '$.createdAt')
        FROM json_each(:rows);
        INSERT INTO messages_fts (rowid, text)
        SELECT rowid, text FROM messages WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(:rows));
        SELECT ${sessionColumns} FROM agent_sessions
        WHERE conversation_id = :conversationId AND agent = :agent AND session_id = :sessionId;`, {
        sessionRowId: crypto.randomUUID(), conversationId, agent, sessionId, folderPath, title, now,
        rows: JSON.stringify(rows),
      });
      return asAgentSession(row);
    },

    /** Session ids already attached to any chat for an agent, so a resume list never offers them twice. */
    async listAgentSessionIds(agent: string): Promise<string[]> {
      const rows = await db.query<{ sessionId: string }>('SELECT DISTINCT session_id AS sessionId FROM agent_sessions WHERE agent = :agent;', { agent });
      return rows.map(row => row.sessionId);
    },

    async getLastAgentSession(conversationId: string, agent: string) {
      const [row] = await db.query<AgentSessionSelect>(`
        SELECT ${sessionColumns} FROM agent_sessions WHERE conversation_id = :conversationId AND agent = :agent
        ORDER BY started_at DESC, rowid DESC LIMIT 1;`, { conversationId, agent });
      // An ended session (e.g. bound to a folder the chat left) cannot be resumed.
      return row?.endedAt == null ? asAgentSession(row) : null;
    },

    /** End the latest sessions of these agents, so the next turn starts a new session with a summary. */
    async endAgentSessions(conversationId: string, agents: string[]): Promise<number> {
      const rows = await db.write(`
        UPDATE agent_sessions SET ended_at = :now
        WHERE conversation_id = :conversationId AND ended_at IS NULL
          AND agent IN (SELECT value FROM json_each(:agents)) RETURNING agent;`,
      { conversationId, agents: JSON.stringify(agents), now: Date.now() });
      return rows.length;
    },

    /** Store the pending packet and retire active sessions in the same transaction. */
    async saveCompaction(conversationId: string, agent: string, packet: unknown): Promise<boolean> {
      const [row] = await db.transaction<{ key: string }>(`
        UPDATE agent_sessions SET ended_at = :now
        WHERE conversation_id = :conversationId AND agent = :agent AND ended_at IS NULL;
        INSERT INTO settings (key, value_json)
        SELECT :key, :json FROM conversations WHERE id = :conversationId
        ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json
        RETURNING key;`, {
        conversationId, agent, now: Date.now(),
        key: `compactContext:${conversationId}:${agent}`, json: JSON.stringify(packet),
      });
      return Boolean(row);
    },

    /** Read the newest compaction boundary for each agent when reopening a chat. Unreadable packets are skipped. */
    async listCompactions(conversationId: string): Promise<CompactionRecord[]> {
      const prefix = `compactContext:${conversationId}:`;
      const rows = await db.query<{ agent: string; packet: string }>(`
        SELECT substr(key, length(:prefix) + 1) AS agent, value_json AS packet
        FROM settings WHERE instr(key, :prefix) = 1;`, { prefix });
      return rows.flatMap(({ agent, packet }) => {
        const value = parseJsonColumn(packet);
        return isRecord(value) ? [compactionOf(agent, value)] : [];
      });
    },

    /** Acknowledge only the packet used by this turn, if it still exists. */
    async acknowledgeCompaction(conversationId: string, agent: string, packet: Record<string, unknown>): Promise<void> {
      await db.write(`
        UPDATE settings SET value_json = :next WHERE key = :key AND value_json = :previous;`, {
        key: `compactContext:${conversationId}:${agent}`,
        previous: JSON.stringify(packet), next: JSON.stringify({ ...packet, pending: false }),
      });
    },

    async listLatestAgentSessions(conversationId: string): Promise<AgentSessionRecord[]> {
      const rows = await db.query<AgentSessionSelect>(`
        SELECT ${sessionColumns} FROM agent_sessions AS session
        WHERE conversation_id = :conversationId AND rowid = (
          SELECT rowid FROM agent_sessions
          WHERE conversation_id = :conversationId AND agent = session.agent
          ORDER BY started_at DESC, rowid DESC LIMIT 1
        ) AND ended_at IS NULL;`, { conversationId });
      return rows.map(row => asAgentSession(row) as AgentSessionRecord);
    },
  };
}
