import { migrate } from './migrate.js';
import { createSqlite } from './sqlite.js';
import { conversationOrder, filterConversations, matchConversations, searchTerms } from './search.js';
import { createHandoffStore } from './handoffs.js';
import { createSessionMemoryStore } from './session-memories.js';
import { createTurnStore } from './turns.js';
import { createWorkspaceStore } from './workspace.js';
import { createQueueStore } from './queue.js';
import { createQuestionStore } from './questions.js';
import { createQuotaSnapshotStore } from './quota-snapshots.js';

/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {import('./sqlite.js').SqlParameters} SqlParameters */
/** @typedef {{name: string, path: string, remote?: boolean, archived?: boolean, defaultAgent?: string | null, defaultModel?: string | null, defaultEffort?: string | null, permission?: string | null, worktreePolicy?: 'ask'|'auto', worktreeCarryChanges?: boolean, setupCommand?: string | null}} ProjectFields */
/** @typedef {{projectId?: string | null, title?: string, pinned?: boolean, archived?: boolean,
 *   worktreePath?: string | null, worktreeBase?: string | null, worktreeRepo?: string | null,
 *   gitBaseHead?: string | null, permission?: string | null}} ConversationFields */
/** @typedef {import('./search.js').ConversationFilter} ConversationFilter */
/** @typedef {{conversationId: string, agent: string, sessionId: string, model?: string | null, effort?: string | null, remote?: boolean, startedAt?: number, endedAt?: number | null, id?: string}} SessionInput */
/** @typedef {{agentSessionId?: string | null, agent?: string | null, model?: string | null, effort?: string | null, text?: string, steps?: unknown[] | null, usage?: object | null, status?: string, meta?: object | null}} MessageFields */

const projectColumns = `id, name, path, remote, archived, default_agent AS defaultAgent,
  default_model AS defaultModel, default_effort AS defaultEffort, permission,
  worktree_policy AS worktreePolicy, worktree_carry AS worktreeCarryChanges,
  setup_command AS setupCommand, created_at AS createdAt, updated_at AS updatedAt`;
const conversationColumns = `id, project_id AS projectId, title, pinned, archived,
  created_at AS createdAt, updated_at AS updatedAt, worktree_path AS worktreePath,
  worktree_base AS worktreeBase, worktree_repo AS worktreeRepo, folder_path AS folderPath,
  permission, git_base_head AS gitBaseHead`;
const sessionColumns = `id, conversation_id AS conversationId, agent, session_id AS sessionId,
  model, effort, remote, started_at AS startedAt, ended_at AS endedAt`;
const messageColumns = `id, conversation_id AS conversationId, agent_session_id AS agentSessionId,
  role, agent, model, effort, json_quote(text) AS textJson, steps_json AS stepsJson,
  usage_json AS usageJson, status, created_at AS createdAt, answer_offset AS answerOffset, meta_json AS metaJson`;

const projectFields = {
  name: 'name', path: 'path', remote: 'remote', archived: 'archived', defaultAgent: 'default_agent',
  defaultModel: 'default_model', defaultEffort: 'default_effort', permission: 'permission',
  worktreePolicy: 'worktree_policy',
  worktreeCarryChanges: 'worktree_carry',
  setupCommand: 'setup_command',
};
const conversationFields = {
  projectId: 'project_id', title: 'title', pinned: 'pinned', archived: 'archived',
  worktreePath: 'worktree_path', worktreeBase: 'worktree_base', worktreeRepo: 'worktree_repo',
  folderPath: 'folder_path', permission: 'permission', gitBaseHead: 'git_base_head',
};
const sessionFields = { model: 'model', effort: 'effort', remote: 'remote', endedAt: 'ended_at' };
const messageFields = {
  agentSessionId: 'agent_session_id', agent: 'agent', model: 'model', effort: 'effort',
  text: 'text', stepsJson: 'steps_json', usageJson: 'usage_json', status: 'status', metaJson: 'meta_json',
};

/** @param {Record<string, string>} fields @param {Partial<SqlParameters>} patch */
function updateFields(fields, patch) {
  const assignments = [];
  /** @type {SqlParameters} */
  const params = {};
  for (const [name, column] of Object.entries(fields)) {
    if (patch[name] === undefined) continue;
    assignments.push(`${column} = :${name}`);
    params[name] = patch[name];
  }
  return { assignments, params };
}

function withRemote(row) {
  return row ? { ...row, remote: Boolean(row.remote) } : null;
}

function asProject(row) {
  return row ? {
    ...withRemote(row), archived: Boolean(row.archived), worktreeCarryChanges: Boolean(row.worktreeCarryChanges),
  } : null;
}

function asConversation(row) {
  return row ? { ...row, pinned: Boolean(row.pinned), archived: Boolean(row.archived) } : null;
}

function asMessage(row) {
  if (!row) return null;
  const { textJson, stepsJson, usageJson, answerOffset, metaJson, ...message } = row;
  let meta = null;
  try { meta = metaJson ? JSON.parse(metaJson) : null; } catch { /* Ignore unreadable metadata. */ }
  // json_quote preserves embedded NULs that the shell's -json text formatter truncates.
  return {
    ...message,
    ...(Number.isSafeInteger(answerOffset) ? { answerOffset } : {}),
    text: JSON.parse(textJson),
    steps: (stepsJson === null ? null : JSON.parse(stepsJson)) ?? [],
    usage: usageJson === null ? null : JSON.parse(usageJson),
    ...(meta && typeof meta === 'object' ? { meta } : {}),
  };
}

/**
 * Open or create the persistent store. Times are Unix milliseconds, flags are
 * booleans, and records use camelCase keys. Missing records return null.
 * @param {Platform} platform
 * @param {{dir?: string, migrations?: import('./migrate.js').Migration[]}} [options] `migrations` is for tests.
 */
export async function openStore(platform, { dir = '~/.stasiunai', migrations } = {}) {
  if (dir === '~' || dir.startsWith('~/')) dir = (await platform.fs.home()) + dir.slice(1);
  if (!dir.startsWith('/')) dir = `./${dir || '.'}`;
  await platform.fs.mkdirp(dir);
  const db = createSqlite(platform, `${dir.replace(/\/+$/, '')}/stasiunai.db`);
  await migrate(db, migrations);

  const repo = {
    ...createTurnStore(db),
    ...createHandoffStore(db),
    ...createSessionMemoryStore(db),
    ...createWorkspaceStore(db),
    ...createQueueStore(db),
    ...createQuestionStore(db),
    ...createQuotaSnapshotStore(db),
    /** @param {ProjectFields & {id?: string, createdAt?: number, updatedAt?: number}} input */
    async createProject({
      name, path, remote = false, archived = false, defaultAgent = null, defaultModel = null,
      defaultEffort = null, permission = null, worktreePolicy = 'ask', worktreeCarryChanges = false,
      setupCommand = null, id = crypto.randomUUID(), createdAt = Date.now(), updatedAt = createdAt,
    }) {
      const [row] = await db.write(`
        INSERT INTO projects (id, name, path, remote, archived, default_agent, default_model,
          default_effort, permission, worktree_policy, worktree_carry, setup_command, created_at, updated_at)
        VALUES (:id, :name, :path, :remote, :archived, :defaultAgent, :defaultModel,
          :defaultEffort, :permission, :worktreePolicy, :worktreeCarryChanges, :setupCommand, :createdAt, :updatedAt)
        RETURNING ${projectColumns};`,
      { id, name, path, remote, archived, defaultAgent, defaultModel, defaultEffort, permission,
        worktreePolicy, worktreeCarryChanges, setupCommand, createdAt, updatedAt });
      return asProject(row);
    },

    /** @param {string} id */
    async getProject(id) {
      const [row] = await db.query(`SELECT ${projectColumns} FROM projects WHERE id = :id;`, { id });
      return asProject(row);
    },

    /** @param {{archived?: boolean | null}} [options] */
    async listProjects({ archived = null } = {}) {
      const rows = await db.query(`SELECT ${projectColumns} FROM projects
        ${archived === null ? '' : 'WHERE archived = :archived'} ORDER BY name COLLATE NOCASE, id;`,
      archived === null ? {} : { archived });
      return rows.map(asProject);
    },

    /** @param {string} id @param {Partial<ProjectFields>} patch */
    async updateProject(id, patch) {
      const { assignments, params } = updateFields(projectFields, patch);
      if (!assignments.length) return repo.getProject(id);
      const [row] = await db.write(`
        UPDATE projects SET ${assignments.join(', ')}, updated_at = MAX(updated_at, :updatedAt)
        WHERE id = :id RETURNING ${projectColumns};`, { ...params, id, updatedAt: Date.now() });
      return asProject(row);
    },

    /** @param {string} id */
    async deleteProject(id) {
      const rows = await db.write('DELETE FROM projects WHERE id = :id RETURNING id;', { id });
      return rows.length > 0;
    },

    /** @param {ConversationFields & {id?: string, createdAt?: number, updatedAt?: number}} [input] */
    async createConversation({
      projectId = null, title, pinned = false, archived = false, gitBaseHead = null,
      id = crypto.randomUUID(), createdAt = Date.now(), updatedAt = createdAt,
    } = {}) {
      const [row] = await db.transaction(`
        INSERT INTO conversations (id, project_id, title, auto_title, pinned, archived, created_at, updated_at, git_base_head)
        VALUES (:id, :projectId, :title, :autoTitle, :pinned, :archived, :createdAt, :updatedAt, :gitBaseHead)
        RETURNING ${conversationColumns};
        INSERT INTO conversations_fts (rowid, title) SELECT rowid, title FROM conversations WHERE id = :id;`,
      { id, projectId, title: title ?? 'Percakapan baru', autoTitle: title === undefined,
        pinned, archived, createdAt, updatedAt, gitBaseHead });
      return asConversation(row);
    },

    /** @param {string} id */
    async getConversation(id) {
      const [row] = await db.query(`SELECT ${conversationColumns} FROM conversations WHERE id = :id;`, { id });
      return asConversation(row);
    },

    /** @param {string} id @param {ConversationFields} patch */
    async updateConversation(id, patch) {
      const { assignments, params } = updateFields(conversationFields, patch);
      if (!assignments.length) return repo.getConversation(id);
      if (patch.projectId !== undefined || patch.title !== undefined) {
        assignments.push('updated_at = MAX(updated_at, :updatedAt)');
        params.updatedAt = Date.now();
      }
      if (patch.title !== undefined) assignments.push('auto_title = 0');
      const [row] = await db.transaction(`
        UPDATE conversations SET ${assignments.join(', ')}
        WHERE id = :id RETURNING ${conversationColumns};
        ${patch.title === undefined ? '' : `
          UPDATE conversations_fts SET title = :title
          WHERE rowid = (SELECT rowid FROM conversations WHERE id = :id);`}`,
      { ...params, id });
      return asConversation(row);
    },

    /** @param {string} id */
    async deleteConversation(id) {
      const rows = await db.transaction(`
        INSERT OR IGNORE INTO workspace_cleanup (path)
        SELECT path FROM conversation_files WHERE conversation_id = :id
          AND NOT EXISTS (SELECT 1 FROM conversation_files AS other
            WHERE other.path = conversation_files.path AND other.conversation_id != :id)
          AND NOT EXISTS (SELECT 1 FROM messages AS other
            WHERE other.conversation_id != :id AND other.role = 'user'
              AND instr(char(10) || replace(other.text, char(13), '') || char(10),
                char(10) || 'Lampiran: ' || conversation_files.path || char(10)) > 0)
        UNION
        SELECT snapshot_path FROM artifacts WHERE conversation_id = :id AND snapshot_path IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM artifacts AS other
            WHERE other.snapshot_path = artifacts.snapshot_path AND other.conversation_id != :id)
          AND NOT EXISTS (SELECT 1 FROM conversation_files AS other
            WHERE other.path = artifacts.snapshot_path AND other.conversation_id != :id);
        DELETE FROM settings WHERE key IN ('memoryMark:' || :id, 'memorySnapshot:' || :id, 'memoryDelivered:' || :id)
          OR instr(key, 'compactContext:' || :id || ':') = 1;
        DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE conversation_id = :id);
        DELETE FROM conversations_fts WHERE rowid = (SELECT rowid FROM conversations WHERE id = :id);
        DELETE FROM conversations WHERE id = :id RETURNING id;`, { id });
      return rows.length > 0;
    },

    /** @param {ConversationFilter} [options] Pass archived: null to include all conversations. */
    async listConversations(options = {}) {
      const { clauses, params } = filterConversations(options);
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await db.query(`SELECT ${conversationColumns} FROM conversations ${where} ${conversationOrder};`, params);
      return rows.map(asConversation);
    },

    /** @param {string} query @param {ConversationFilter} [options] */
    async searchConversations(query, options = {}) {
      const terms = searchTerms(query);
      if (!terms.length) return [];
      const { clauses, params } = filterConversations(options);
      clauses.push(matchConversations(terms, params));
      const rows = await db.query(`
        SELECT ${conversationColumns} FROM conversations
        WHERE ${clauses.join(' AND ')} ${conversationOrder};`, params);
      return rows.map(asConversation);
    },

    /** @param {SessionInput} input */
    async saveAgentSession(input) {
      const {
        conversationId, agent, sessionId, model = null, effort = null, remote = false,
        id = crypto.randomUUID(), startedAt = Date.now(), endedAt = null,
      } = input;
      const { assignments } = updateFields(sessionFields, input);
      const [row] = await db.write(`
        INSERT INTO agent_sessions (id, conversation_id, agent, session_id, model, effort, remote, started_at, ended_at)
        VALUES (:id, :conversationId, :agent, :sessionId, :model, :effort, :remote, :startedAt, :endedAt)
        ON CONFLICT (conversation_id, agent, session_id) DO UPDATE SET ${assignments.join(', ') || 'id = agent_sessions.id'}
        RETURNING ${sessionColumns};`, { id, conversationId, agent, sessionId, model, effort, remote, startedAt, endedAt });
      return withRemote(row);
    },

    /**
     * Attach a CLI session to a chat: its id, folder, title, and history, in one transaction.
     * Imported history is plain text and always precedes the chat's own messages.
     * @param {{ conversationId: string, agent: string, sessionId: string, folderPath: string, title?: string,
     *   messages: { role: 'user' | 'assistant', text: string }[] }} input
     */
    async importAgentSession({ conversationId, agent, sessionId, folderPath, title = '', messages }) {
      const now = Date.now();
      const rows = messages.map((message, index) => ({
        id: crypto.randomUUID(), role: message.role, text: message.text,
        createdAt: now - (messages.length - index) * 1000,
      }));
      const [row] = await db.transaction(`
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
      return withRemote(row);
    },

    /** Session ids already attached to any chat for an agent, so a resume list never offers them twice. @param {string} agent */
    async listAgentSessionIds(agent) {
      const rows = await db.query('SELECT DISTINCT session_id AS sessionId FROM agent_sessions WHERE agent = :agent;', { agent });
      return rows.map(row => row.sessionId);
    },

    /** @param {string} conversationId @param {string} agent */
    async getLastAgentSession(conversationId, agent) {
      const [row] = await db.query(`
        SELECT ${sessionColumns} FROM agent_sessions WHERE conversation_id = :conversationId AND agent = :agent
        ORDER BY started_at DESC, rowid DESC LIMIT 1;`, { conversationId, agent });
      // An ended session (e.g. bound to a folder the chat left) cannot be resumed.
      return row?.endedAt == null ? withRemote(row) : null;
    },

    /**
     * End the latest sessions of these agents, so the next turn starts a new session with a summary.
     * @param {string} conversationId @param {string[]} agents
     */
    async endAgentSessions(conversationId, agents) {
      const rows = await db.write(`
        UPDATE agent_sessions SET ended_at = :now
        WHERE conversation_id = :conversationId AND ended_at IS NULL
          AND agent IN (SELECT value FROM json_each(:agents)) RETURNING agent;`,
      { conversationId, agents: JSON.stringify(agents), now: Date.now() });
      return rows.length;
    },

    /** Store the pending packet and retire active sessions in the same transaction. */
    async saveCompaction(conversationId, agent, packet) {
      const [row] = await db.transaction(`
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

    /** Read the newest compaction boundary for each agent when reopening a chat. */
    async listCompactions(conversationId) {
      const prefix = `compactContext:${conversationId}:`;
      const rows = await db.query(`
        SELECT substr(key, length(:prefix) + 1) AS agent, value_json AS packet
        FROM settings WHERE instr(key, :prefix) = 1;`, { prefix });
      return rows.map(({ agent, packet }) => {
        const { lastMessageId, summary, createdAt, body, uptoMessageId } = JSON.parse(packet);
        return { agent, lastMessageId, summary, createdAt, body, uptoMessageId };
      });
    },

    /** Acknowledge only the packet used by this turn, if it still exists. */
    async acknowledgeCompaction(conversationId, agent, packet) {
      await db.write(`
        UPDATE settings SET value_json = :next WHERE key = :key AND value_json = :previous;`, {
        key: `compactContext:${conversationId}:${agent}`,
        previous: JSON.stringify(packet), next: JSON.stringify({ ...packet, pending: false }),
      });
    },

    /** @param {string} conversationId */
    async listLatestAgentSessions(conversationId) {
      const rows = await db.query(`
        SELECT ${sessionColumns} FROM agent_sessions AS session
        WHERE conversation_id = :conversationId AND rowid = (
          SELECT rowid FROM agent_sessions
          WHERE conversation_id = :conversationId AND agent = session.agent
          ORDER BY started_at DESC, rowid DESC LIMIT 1
        ) AND ended_at IS NULL;`, { conversationId });
      return rows.map(withRemote);
    },

    /** @param {MessageFields & {conversationId: string, role: string, id?: string, createdAt?: number}} input */
    async addMessage({
      conversationId, role, agentSessionId = null, agent = null, model = null, effort = null,
      text = '', steps = [], usage = null, status = 'done', id = crypto.randomUUID(), createdAt = Date.now(),
    }) {
      const [row] = await db.transaction(`
        UPDATE conversations SET updated_at = MAX(updated_at, :createdAt) WHERE id = :conversationId;
        INSERT INTO messages (id, conversation_id, agent_session_id, role, agent, model, effort,
          text, steps_json, usage_json, status, created_at)
        VALUES (:id, :conversationId, :agentSessionId, :role, :agent, :model, :effort,
          :text, :stepsJson, :usageJson, :status, :createdAt)
        RETURNING ${messageColumns};
        INSERT INTO messages_fts (rowid, text) SELECT rowid, text FROM messages WHERE id = :id;`, {
        id, conversationId, agentSessionId, role, agent, model, effort, text,
        stepsJson: steps === null ? null : JSON.stringify(steps), usageJson: usage === null ? null : JSON.stringify(usage),
        status, createdAt,
      });
      return asMessage(row);
    },

    /** @param {string} id */
    async getMessage(id) {
      const [row] = await db.query(`SELECT ${messageColumns} FROM messages WHERE id = :id;`, { id });
      return asMessage(row);
    },

    /** @param {string} conversationId @param {{includeCodexSessionId?: boolean}} [options] */
    async listMessages(conversationId, { includeCodexSessionId = false } = {}) {
      const codexSessionColumn = includeCodexSessionId
        ? `, (SELECT session_id FROM agent_sessions WHERE id = messages.agent_session_id
              AND conversation_id = messages.conversation_id AND agent = 'codex') AS codexSessionId`
        : '';
      const rows = await db.query(`
        SELECT ${messageColumns}${codexSessionColumn} FROM messages WHERE conversation_id = :conversationId
        ORDER BY created_at, rowid;`, { conversationId });
      return rows.map(asMessage);
    },

    /** Remove only this prompt, preserving retry data and other outcomes. @param {string} id */
    async dismissNetworkIssue(id) {
      await db.transaction(`
        UPDATE messages SET meta_json = json_remove(meta_json, '$.networkIssue')
        WHERE id = :id AND meta_json IS NOT NULL;`, { id });
    },

    /** Remove only the Plan MCP prompt. @param {string} id */
    async dismissMcpIssue(id) {
      await db.transaction(`
        UPDATE messages SET meta_json = json_remove(meta_json, '$.mcpIssue')
        WHERE id = :id AND meta_json IS NOT NULL;`, { id });
    },

    /** @param {string} id @param {MessageFields} patch */
    async updateMessage(id, { steps, usage, meta, ...patch }) {
      const { assignments, params } = updateFields(messageFields, {
        ...patch, stepsJson: steps === null ? null : JSON.stringify(steps),
        usageJson: usage === null ? null : JSON.stringify(usage),
        metaJson: meta === undefined ? undefined : meta === null ? null : JSON.stringify(meta),
      });
      if (!assignments.length) return repo.getMessage(id);
      const [row] = await db.transaction(`
        UPDATE conversations SET updated_at = MAX(updated_at, :updatedAt)
        WHERE id = (SELECT conversation_id FROM messages WHERE id = :id);
        UPDATE messages SET ${assignments.join(', ')} WHERE id = :id RETURNING ${messageColumns};
        ${patch.text === undefined ? '' : `
          UPDATE messages_fts SET text = :text WHERE rowid = (SELECT rowid FROM messages WHERE id = :id);`}`,
      { ...params, id, updatedAt: Date.now() });
      return asMessage(row);
    },

    /** @param {string} id */
    async deleteMessage(id) {
      const rows = await db.transaction(`
        DELETE FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id = :id);
        DELETE FROM messages WHERE id = :id RETURNING id;`, { id });
      return rows.length > 0;
    },

    /**
     * Artifacts registered inside a folder (e.g. a worktree) that have no copy in StasiunAI storage.
     * @param {string} conversationId @param {string} folder
     */
    async countUncopiedArtifacts(conversationId, folder) {
      const [row] = await db.query(`SELECT count(*) AS count FROM artifacts
        WHERE conversation_id = :conversationId AND snapshot_path IS NULL
          AND substr(path, 1, length(:prefix)) = :prefix;`, { conversationId, prefix: `${folder.replace(/\/+$/, '')}/` });
      return Number(row?.count ?? 0);
    },

    /** @param {string} key @param {unknown} [fallback] */
    async getSetting(key, fallback = null) {
      const [row] = await db.query('SELECT value_json FROM settings WHERE key = :key;', { key });
      return row ? JSON.parse(row.value_json) : fallback;
    },

    /** @param {string} key @param {unknown} value A JSON-serializable value. */
    async setSetting(key, value) {
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError('Pengaturan harus berupa nilai JSON.');
      await db.write(`
        INSERT INTO settings (key, value_json) VALUES (:key, :json)
        ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json;`, { key, json });
    },
  };

  return repo;
}
