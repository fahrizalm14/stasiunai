import type { SqliteClient } from './sqlite.js';

export type QueueStatus = 'queued' | 'running' | 'done' | 'error' | 'stopped' | 'interrupted' | 'cancelled';

export interface QueueInput {
  conversationId: string;
  prompt: string;
  titleText?: string | null;
  files?: string[];
  agent: string;
  model?: string | null;
  effort?: string | null;
  permission?: string | null;
  cwd: string;
  remote?: boolean;
  networkAccess?: boolean;
  mcpAccess?: boolean;
  /** JSON of the continuation message that replaces the prompt when the session still exists. */
  continuation?: string | null;
  kind?: 'message' | 'answer' | 'retry';
  priority?: number;
  clientKey?: string | null;
  id?: string;
  createdAt?: number;
}

export interface QueueItem {
  id: string;
  conversationId: string;
  clientKey: string | null;
  kind: string;
  priority: number;
  prompt: string;
  titleText: string | null;
  files: string[];
  agent: string;
  model: string | null;
  effort: string | null;
  permission: string | null;
  cwd: string;
  remote: boolean;
  networkAccess: boolean;
  mcpAccess: boolean;
  continuation: string | null;
  status: QueueStatus;
  assistantMessageId: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
}

/** Raw row from `queueColumns`: JSON columns are text, flags are 0/1. */
export interface QueueSelect {
  id: string;
  conversationId: string;
  clientKey: string | null;
  kind: string;
  priority: number;
  promptJson: string;
  titleText: string | null;
  filesJson: string | null;
  agent: string;
  model: string | null;
  effort: string | null;
  permission: string | null;
  cwd: string;
  remote: number;
  networkAccess: number;
  mcpAccess: number;
  continuation: string | null;
  status: QueueStatus;
  assistantMessageId: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
}

/** Named SQL parameters for `insertQueueSql`. A type alias keeps it assignable to `SqlParameters`. */
export type QueueParams = {
  queueId: string;
  conversationId: string;
  clientKey: string | null;
  kind: string;
  priority: number;
  prompt: string;
  titleText: string | null;
  files: string;
  agent: string;
  model: string | null;
  effort: string | null;
  permission: string | null;
  cwd: string;
  remote: boolean;
  networkAccess: boolean;
  mcpAccess: boolean;
  continuation: string | null;
  createdAt: number;
};

export const queueColumns = `id, conversation_id AS conversationId, client_key AS clientKey, kind, priority,
  json_quote(prompt) AS promptJson, title_text AS titleText, files_json AS filesJson, agent, model, effort,
  permission, cwd, remote, network_access AS networkAccess, mcp_access AS mcpAccess, continuation, status, assistant_message_id AS assistantMessageId,
  created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt`;

export function asQueueItem(row: QueueSelect | undefined): QueueItem | null {
  if (!row) return null;
  const { promptJson, filesJson, remote, networkAccess, mcpAccess, ...item } = row;
  let files: unknown = [];
  try { files = JSON.parse(filesJson ?? '[]'); } catch { /* Keep an unreadable list empty. */ }
  return {
    ...item, prompt: JSON.parse(promptJson) as string,
    files: Array.isArray(files) ? files.map(String) : [],
    remote: Boolean(remote), networkAccess: Boolean(networkAccess), mcpAccess: Boolean(mcpAccess),
  };
}

/** SQL that inserts one queue row from the standard parameter names. */
export const insertQueueSql = `
  INSERT INTO turn_queue (id, conversation_id, client_key, kind, priority, prompt, title_text, files_json,
    agent, model, effort, permission, cwd, remote, network_access, mcp_access, continuation, status, created_at)
  SELECT :queueId, :conversationId, :clientKey, :kind, :priority, :prompt, :titleText, :files,
    :agent, :model, :effort, :permission, :cwd, :remote, :networkAccess, :mcpAccess, :continuation, 'queued', :createdAt`;

export function queueParams({
  conversationId, prompt, titleText = null, files = [], agent, model = null, effort = null,
  permission = null, cwd, remote = false, networkAccess = false, mcpAccess = false, continuation = null, kind = 'message', priority = 0, clientKey = null,
  id = crypto.randomUUID(), createdAt = Date.now(),
}: QueueInput): QueueParams {
  return {
    queueId: id, conversationId, clientKey, kind, priority, prompt, titleText,
    files: JSON.stringify(files), agent, model, effort, permission, cwd, remote, networkAccess: networkAccess === true, mcpAccess: mcpAccess === true, continuation, createdAt,
  };
}

export function createQueueStore(db: SqliteClient) {
  return {
    /** Add a turn to the end of its chat queue. The client key makes double submits idempotent. */
    async enqueueTurn(input: QueueInput): Promise<{ item: QueueItem; created: boolean }> {
      const params = queueParams(input);
      const [row] = await db.transaction<QueueSelect>(`
        ${insertQueueSql}
        WHERE :clientKey IS NULL OR NOT EXISTS (SELECT 1 FROM turn_queue WHERE client_key = :clientKey);
        SELECT ${queueColumns} FROM turn_queue
        WHERE id = :queueId OR (:clientKey IS NOT NULL AND client_key = :clientKey) LIMIT 1;`, params);
      const item = asQueueItem(row);
      if (!item) throw new Error('Antrean tidak ditemukan setelah disimpan.');
      return { item, created: item.id === params.queueId };
    },

    async getQueued(id: string): Promise<QueueItem | null> {
      const [row] = await db.query<QueueSelect>(`SELECT ${queueColumns} FROM turn_queue WHERE id = :id;`, { id });
      return asQueueItem(row);
    },

    /** Queue row explicitly linked to an assistant message, if any. */
    async getQueueForMessage(assistantMessageId: string): Promise<QueueItem | null> {
      const [row] = await db.query<QueueSelect>(`SELECT ${queueColumns} FROM turn_queue
        WHERE assistant_message_id = :assistantMessageId ORDER BY created_at DESC, rowid DESC LIMIT 1;`, { assistantMessageId });
      return asQueueItem(row);
    },

    /** Unfinished queue rows in execution order (answers first, then FIFO). */
    async listQueue({ conversationId = null, statuses = ['queued', 'running', 'interrupted'] }: {
      conversationId?: string | null; statuses?: QueueStatus[];
    } = {}): Promise<QueueItem[]> {
      const rows = await db.query<QueueSelect>(`
        SELECT ${queueColumns} FROM turn_queue
        WHERE status IN (SELECT value FROM json_each(:statuses))
          AND (:conversationId IS NULL OR conversation_id = :conversationId)
        ORDER BY priority DESC, created_at, rowid;`, { conversationId, statuses: JSON.stringify(statuses) });
      return rows.map(row => asQueueItem(row) as QueueItem);
    },

    /**
     * Move queued rows of one chat that still point to a folder to another folder.
     * Scoped by conversation, queued status, and old cwd so other chats, folders, and turns stay untouched.
     */
    async retargetQueued({ conversationId, fromCwd, toCwd }: { conversationId: string; fromCwd: string; toCwd: string }) {
      return db.write(`
        UPDATE turn_queue SET cwd = :toCwd
        WHERE conversation_id = :conversationId AND status = 'queued' AND cwd = :fromCwd
        RETURNING id, conversation_id AS conversationId, status, cwd;`,
      { conversationId, fromCwd, toCwd });
    },

    /** Cancel queued rows of one chat that still point to a folder. */
    async cancelQueuedAt({ conversationId, cwd }: { conversationId: string; cwd: string }) {
      return db.write(`
        UPDATE turn_queue SET status = 'cancelled', ended_at = :now
        WHERE conversation_id = :conversationId AND status = 'queued' AND cwd = :cwd
        RETURNING id, conversation_id AS conversationId, status, ended_at AS endedAt;`,
      { conversationId, cwd, now: Date.now() });
    },

    /** Cancel a row that has not started. Returns false when it already ran. */
    async cancelQueued(id: string): Promise<boolean> {
      const rows = await db.write<{ id: string }>(`
        UPDATE turn_queue SET status = 'cancelled', ended_at = :now
        WHERE id = :id AND status = 'queued' RETURNING id;`, { id, now: Date.now() });
      return rows.length > 0;
    },

    /** Move a row that has not started to the front of its chat queue. */
    async promoteQueued(id: string, priority: number): Promise<boolean> {
      const rows = await db.write<{ id: string }>(`
        UPDATE turn_queue SET priority = :priority
        WHERE id = :id AND status = 'queued' RETURNING id;`, { id, priority });
      return rows.length > 0;
    },

    /** A queued row the agent read inside an already running turn. */
    async completeQueued(id: string): Promise<boolean> {
      const now = Date.now();
      const rows = await db.write<{ id: string }>(`
        UPDATE turn_queue SET status = 'done', started_at = coalesce(started_at, :now), ended_at = :now
        WHERE id = :id AND status = 'queued' RETURNING id;`, { id, now });
      return rows.length > 0;
    },

    /** Dismiss an interrupted row after the user has seen it. */
    async dismissInterrupted(id: string): Promise<boolean> {
      const rows = await db.write<{ id: string }>(`
        UPDATE turn_queue SET status = 'stopped', ended_at = coalesce(ended_at, :now)
        WHERE id = :id AND status = 'interrupted' RETURNING id;`, { id, now: Date.now() });
      return rows.length > 0;
    },

    /** Record how a started row ended. Only running rows can end. */
    async finishQueued(id: string, status: 'done' | 'error' | 'stopped'): Promise<boolean> {
      const rows = await db.write<{ id: string }>(`
        UPDATE turn_queue SET status = :status, ended_at = :now
        WHERE id = :id AND status = 'running' RETURNING id;`, { id, status, now: Date.now() });
      return rows.length > 0;
    },

    /**
     * After a restart, rows that were running when the window closed become interrupted,
     * together with their streaming assistant messages. Queued rows stay untouched.
     * Rows listed in `keep` are still owned by a live host session: they stay running, and so
     * do their messages, so the UI can adopt them again.
     */
    async recoverQueue({ keep = [] }: { keep?: string[] } = {}) {
      const now = Date.now();
      const kept = JSON.stringify(keep.map(String));
      return db.transaction<{ id: string; conversationId: string }>(`
        UPDATE messages SET status = 'interrupted'
        WHERE role = 'assistant' AND status = 'streaming' AND id NOT IN (
          SELECT assistant_message_id FROM turn_queue
          WHERE status = 'running' AND assistant_message_id IS NOT NULL
            AND id IN (SELECT value FROM json_each(:kept)));
        UPDATE turn_queue SET status = 'interrupted', ended_at = :now
        WHERE status = 'running' AND id NOT IN (SELECT value FROM json_each(:kept))
        RETURNING id, conversation_id AS conversationId;`, { now, kept });
    },
  };
}
