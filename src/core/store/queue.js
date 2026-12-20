/** @typedef {ReturnType<typeof import('./sqlite.js').createSqlite>} Sqlite */
/**
 * @typedef {'queued'|'running'|'done'|'error'|'stopped'|'interrupted'|'cancelled'} QueueStatus
 * @typedef {{conversationId: string, prompt: string, titleText?: string | null, files?: string[],
 *   agent: string, model?: string | null, effort?: string | null, permission?: string | null,
 *   cwd: string, remote?: boolean, networkAccess?: boolean, mcpAccess?: boolean, kind?: 'message'|'answer'|'retry', priority?: number,
 *   clientKey?: string | null, id?: string, createdAt?: number}} QueueInput
 * @typedef {{id: string, conversationId: string, clientKey: string | null, kind: string, priority: number,
 *   prompt: string, titleText: string | null, files: string[], agent: string, model: string | null,
 *   effort: string | null, permission: string | null, cwd: string, remote: boolean, networkAccess: boolean, mcpAccess: boolean, status: QueueStatus,
 *   assistantMessageId: string | null, createdAt: number, startedAt: number | null, endedAt: number | null}} QueueItem
 */

export const queueColumns = `id, conversation_id AS conversationId, client_key AS clientKey, kind, priority,
  json_quote(prompt) AS promptJson, title_text AS titleText, files_json AS filesJson, agent, model, effort,
  permission, cwd, remote, network_access AS networkAccess, mcp_access AS mcpAccess, status, assistant_message_id AS assistantMessageId,
  created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt`;

/** @returns {QueueItem | null} */
export function asQueueItem(row) {
  if (!row) return null;
  const { promptJson, filesJson, ...item } = row;
  let files = [];
  try { files = JSON.parse(filesJson); } catch { /* Keep an unreadable list empty. */ }
  return {
    ...item, prompt: JSON.parse(promptJson), files: Array.isArray(files) ? files.map(String) : [],
    remote: Boolean(item.remote), networkAccess: Boolean(item.networkAccess), mcpAccess: Boolean(item.mcpAccess),
  };
}

/** SQL that inserts one queue row from the standard parameter names. */
export const insertQueueSql = `
  INSERT INTO turn_queue (id, conversation_id, client_key, kind, priority, prompt, title_text, files_json,
    agent, model, effort, permission, cwd, remote, network_access, mcp_access, status, created_at)
  SELECT :queueId, :conversationId, :clientKey, :kind, :priority, :prompt, :titleText, :files,
    :agent, :model, :effort, :permission, :cwd, :remote, :networkAccess, :mcpAccess, 'queued', :createdAt`;

/** @param {QueueInput} input */
export function queueParams({
  conversationId, prompt, titleText = null, files = [], agent, model = null, effort = null,
  permission = null, cwd, remote = false, networkAccess = false, mcpAccess = false, kind = 'message', priority = 0, clientKey = null,
  id = crypto.randomUUID(), createdAt = Date.now(),
}) {
  return {
    queueId: id, conversationId, clientKey, kind, priority, prompt, titleText,
    files: JSON.stringify(files), agent, model, effort, permission, cwd, remote, networkAccess: networkAccess === true, mcpAccess: mcpAccess === true, createdAt,
  };
}

/** @param {Sqlite} db */
export function createQueueStore(db) {
  return {
    /**
     * Add a turn to the end of its chat queue. The client key makes double submits idempotent.
     * @param {QueueInput} input
     * @returns {Promise<{item: QueueItem, created: boolean}>}
     */
    async enqueueTurn(input) {
      const params = queueParams(input);
      const [row] = await db.transaction(`
        ${insertQueueSql}
        WHERE :clientKey IS NULL OR NOT EXISTS (SELECT 1 FROM turn_queue WHERE client_key = :clientKey);
        SELECT ${queueColumns} FROM turn_queue
        WHERE id = :queueId OR (:clientKey IS NOT NULL AND client_key = :clientKey) LIMIT 1;`, params);
      const item = asQueueItem(row);
      return { item, created: item.id === params.queueId };
    },

    /** @param {string} id */
    async getQueued(id) {
      const [row] = await db.query(`SELECT ${queueColumns} FROM turn_queue WHERE id = :id;`, { id });
      return asQueueItem(row);
    },

    /** Queue row explicitly linked to an assistant message, if any. @param {string} assistantMessageId */
    async getQueueForMessage(assistantMessageId) {
      const [row] = await db.query(`SELECT ${queueColumns} FROM turn_queue
        WHERE assistant_message_id = :assistantMessageId ORDER BY created_at DESC, rowid DESC LIMIT 1;`, { assistantMessageId });
      return asQueueItem(row);
    },

    /**
     * Unfinished queue rows in execution order (answers first, then FIFO).
     * @param {{conversationId?: string | null, statuses?: QueueStatus[]}} [options]
     */
    async listQueue({ conversationId = null, statuses = ['queued', 'running', 'interrupted'] } = {}) {
      const rows = await db.query(`
        SELECT ${queueColumns} FROM turn_queue
        WHERE status IN (SELECT value FROM json_each(:statuses))
          AND (:conversationId IS NULL OR conversation_id = :conversationId)
        ORDER BY priority DESC, created_at, rowid;`, { conversationId, statuses: JSON.stringify(statuses) });
      return rows.map(asQueueItem);
    },

    /**
     * Move queued rows of one chat that still point to a folder to another folder.
     * Scoped by conversation, queued status, and old cwd so other chats, folders, and turns stay untouched.
     * @param {{conversationId: string, fromCwd: string, toCwd: string}} input
     */
    async retargetQueued({ conversationId, fromCwd, toCwd }) {
      return db.write(`
        UPDATE turn_queue SET cwd = :toCwd
        WHERE conversation_id = :conversationId AND status = 'queued' AND cwd = :fromCwd
        RETURNING id, conversation_id AS conversationId, status, cwd;`,
      { conversationId, fromCwd, toCwd });
    },

    /**
     * Cancel queued rows of one chat that still point to a folder.
     * @param {{conversationId: string, cwd: string}} input
     */
    async cancelQueuedAt({ conversationId, cwd }) {
      return db.write(`
        UPDATE turn_queue SET status = 'cancelled', ended_at = :now
        WHERE conversation_id = :conversationId AND status = 'queued' AND cwd = :cwd
        RETURNING id, conversation_id AS conversationId, status, ended_at AS endedAt;`,
      { conversationId, cwd, now: Date.now() });
    },

    /** Cancel a row that has not started. Returns false when it already ran. @param {string} id */
    async cancelQueued(id) {
      const rows = await db.write(`
        UPDATE turn_queue SET status = 'cancelled', ended_at = :now
        WHERE id = :id AND status = 'queued' RETURNING id;`, { id, now: Date.now() });
      return rows.length > 0;
    },

    /** Move a row that has not started to the front of its chat queue. @param {string} id @param {number} priority */
    async promoteQueued(id, priority) {
      const rows = await db.write(`
        UPDATE turn_queue SET priority = :priority
        WHERE id = :id AND status = 'queued' RETURNING id;`, { id, priority });
      return rows.length > 0;
    },

    /** A queued row the agent read inside an already running turn. @param {string} id */
    async completeQueued(id) {
      const now = Date.now();
      const rows = await db.write(`
        UPDATE turn_queue SET status = 'done', started_at = coalesce(started_at, :now), ended_at = :now
        WHERE id = :id AND status = 'queued' RETURNING id;`, { id, now });
      return rows.length > 0;
    },

    /** Dismiss an interrupted row after the user has seen it. @param {string} id */
    async dismissInterrupted(id) {
      const rows = await db.write(`
        UPDATE turn_queue SET status = 'stopped', ended_at = coalesce(ended_at, :now)
        WHERE id = :id AND status = 'interrupted' RETURNING id;`, { id, now: Date.now() });
      return rows.length > 0;
    },

    /**
     * Record how a started row ended. Only running rows can end.
     * @param {string} id @param {'done'|'error'|'stopped'} status
     */
    async finishQueued(id, status) {
      const rows = await db.write(`
        UPDATE turn_queue SET status = :status, ended_at = :now
        WHERE id = :id AND status = 'running' RETURNING id;`, { id, status, now: Date.now() });
      return rows.length > 0;
    },

    /**
     * After a restart, rows that were running when the window closed become interrupted,
     * together with their streaming assistant messages. Queued rows stay untouched.
     * Rows listed in `keep` are still owned by a live host session: they stay running, and so
     * do their messages, so the UI can adopt them again.
     * @param {{keep?: string[]}} [options]
     */
    async recoverQueue({ keep = [] } = {}) {
      const now = Date.now();
      const kept = JSON.stringify(keep.map(String));
      return db.transaction(`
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
