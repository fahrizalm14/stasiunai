import type { RecordedStep } from '../types.js';
import { createdPullRequests, insertCreatedPullRequests } from './chat-pull-requests.js';
import type { SqliteClient } from './sqlite.js';

export interface TurnInput {
  conversationId: string;
  agent: string;
  model?: string | null;
  effort?: string | null;
  remote?: boolean;
  prompt: string;
  files?: string[];
  queueId?: string | null;
  managedArtifacts?: boolean;
}

export interface TurnOutput {
  text: string;
  answerOffset?: number | null;
  steps: RecordedStep[];
  /** Usage is stored as JSON as reported by the agent; its shape is not checked here. */
  usage: unknown;
  status: string;
  meta?: Record<string, unknown> | null;
}

const needsTitle = `id = :conversationId AND auto_title = 1 AND NOT EXISTS (
  SELECT 1 FROM messages WHERE conversation_id = :conversationId AND role = 'user'
)`;

// The first checkpoint replaces any previous replay. Later checkpoints merge
// changed array entries by position so step IDs and ordering survive reopening.
const mergeSteps = `(
  SELECT json_group_array(json(step)) FROM (
    SELECT CAST(old.key AS INTEGER) AS position, old.value AS step
    FROM json_each(messages.steps_json) old
    WHERE json_type(:stepChanges, '$."' || old.key || '"') IS NULL
    UNION ALL
    SELECT CAST(key AS INTEGER), value FROM json_each(:stepChanges)
    ORDER BY position
  )
)`;

export function createTurnStore(db: SqliteClient) {
  return {
    /** Claim or settle a memory proposal without replacing other turn metadata. Returns the stored action JSON. */
    async setMemoryActionStatus(conversationId: string, id: string, from: string, to: string): Promise<unknown> {
      const [row] = await db.transaction<{ action: string }>(`
        UPDATE messages SET meta_json = json_set(meta_json, '$.memoryAction.status', :to)
        WHERE id = :id AND conversation_id = :conversationId AND role = 'assistant' AND status = 'done'
          AND json_extract(meta_json, '$.memoryAction.status') = :from
        RETURNING json_extract(meta_json, '$.memoryAction') AS action;`, { conversationId, id, from, to });
      return row ? JSON.parse(row.action) as unknown : null;
    },

    async insertTurn({ conversationId, agent, model = null, effort = null, prompt, files = [], queueId = null, managedArtifacts = false }: TurnInput, {
      userMessageId = crypto.randomUUID(), assistantMessageId = crypto.randomUUID(), createdAt = Date.now(),
    } = {}): Promise<{
      title: string; updatedAt: number; sessionId: string | undefined; userMessageId: string; assistantMessageId: string; createdAt: number;
    }> {
      const cleanPrompt = prompt.replace(/\s+/g, ' ').trim();
      const title = cleanPrompt ? Array.from(cleanPrompt).slice(0, 240).join('') : 'Percakapan baru';
      // A queued turn is claimed in the same transaction that records it, so it can start only once.
      const pending = `NOT EXISTS (SELECT 1 FROM messages WHERE id = :assistantMessageId)`;
      const claimed = `${pending} AND (:queueId IS NULL OR EXISTS (SELECT 1 FROM turn_queue
        WHERE id = :queueId AND assistant_message_id = :assistantMessageId))`;
      const [row] = await db.transaction<{ title: string; updatedAt: number; sessionId: string | null }>(`
        UPDATE turn_queue SET status = 'running', started_at = :createdAt, assistant_message_id = :assistantMessageId
        WHERE id = :queueId AND status = 'queued' AND ${pending};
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
        SELECT rowid, text FROM messages WHERE id IN (:userMessageId, :assistantMessageId) AND changes() = 1;
        INSERT OR IGNORE INTO conversation_files (conversation_id, path)
        SELECT :conversationId, value FROM json_each(:files) WHERE EXISTS (SELECT 1 FROM messages WHERE id = :assistantMessageId);
        DELETE FROM workspace_cleanup WHERE path IN (SELECT value FROM json_each(:files)) AND EXISTS (SELECT 1 FROM messages WHERE id = :assistantMessageId);

        SELECT c.title, c.updated_at AS updatedAt, s.session_id AS sessionId
        FROM messages m JOIN conversations c ON c.id = m.conversation_id
        LEFT JOIN agent_sessions s ON s.id = m.agent_session_id
        WHERE m.id = :assistantMessageId;`,
      { conversationId, agent, model, effort, prompt, title, userMessageId, assistantMessageId, createdAt,
        files: JSON.stringify(files), queueId, meta: managedArtifacts ? JSON.stringify({ managedArtifacts }) : null });
      if (!row) throw Object.assign(new Error('Pesan antrean sudah dijalankan atau dibatalkan.'), { code: 'EQUEUE' });
      return { ...row, sessionId: row.sessionId ?? undefined, userMessageId, assistantMessageId, createdAt };
    },

    /** Persist a finished or checkpointed turn. `stepChanges` is merged by position when given. */
    async saveTurn({ conversationId, assistantMessageId, agent, model = null, effort = null, remote }:
      TurnInput & { assistantMessageId: string },
    { text, answerOffset = null, steps, usage, status, meta = null }: TurnOutput,
    newSessionId: string | null,
    stepChanges?: Record<number, RecordedStep>): Promise<void> {
      const now = Date.now();
      const prs = createdPullRequests(stepChanges === undefined ? steps : Object.values(stepChanges));
      const stepAssignment = stepChanges === undefined ? 'steps_json = :steps,'
        : Object.keys(stepChanges).length ? `steps_json = ${mergeSteps},` : '';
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
        UPDATE messages SET text = :text, answer_offset = :answerOffset, ${stepAssignment} usage_json = :usage, status = :status,
          meta_json = coalesce(:meta, meta_json)
        WHERE id = :assistantMessageId;
        ${prs.length ? insertCreatedPullRequests : ''}
        UPDATE conversations SET updated_at = MAX(updated_at, :now) WHERE id = :conversationId;`,
      { assistantMessageId, conversationId, text, answerOffset,
        ...(prs.length ? { createdPullRequests: JSON.stringify(prs) } : {}),
        ...(stepChanges === undefined ? { steps: JSON.stringify(steps) }
          : stepAssignment ? { stepChanges: JSON.stringify(stepChanges) } : {}),
        usage: usage === null ? null : JSON.stringify(usage), status, now, meta: meta === null ? null : JSON.stringify(meta),
        ...(newSessionId === null ? {} : {
          id: crypto.randomUUID(), agent, sessionId: newSessionId, model, effort, remote: remote ?? null,
        }) });
    },

    async saveTurnStepChanges(assistantMessageId: string, stepChanges: Record<number, RecordedStep>): Promise<void> {
      if (!Object.keys(stepChanges).length) return;
      const prs = createdPullRequests(Object.values(stepChanges));
      await db.transaction(`
        UPDATE messages SET steps_json = ${mergeSteps} WHERE id = :assistantMessageId;
        ${prs.length ? insertCreatedPullRequests : ''}
        UPDATE conversations SET updated_at = MAX(updated_at, :now)
        WHERE id = (SELECT conversation_id FROM messages WHERE id = :assistantMessageId);`,
      { assistantMessageId, stepChanges: JSON.stringify(stepChanges), now: Date.now(),
        ...(prs.length ? { createdPullRequests: JSON.stringify(prs) } : {}) });
    },
  };
}
