import { asQueueItem, insertQueueSql, queueColumns, queueParams } from './queue.js';

/** @typedef {ReturnType<typeof import('./sqlite.js').createSqlite>} Sqlite */
/**
 * @typedef {{id: string, conversationId: string, messageId: string | null, prompt: string, options: string[],
 *   context: Record<string, any>, status: 'pending'|'answered'|'dismissed', answer: string | null,
 *   createdAt: number, answeredAt: number | null}} QuestionRow
 */

const columns = `id, conversation_id AS conversationId, message_id AS messageId, json_quote(prompt) AS promptJson,
  options_json AS optionsJson, context_json AS contextJson, status, json_quote(answer) AS answerJson,
  created_at AS createdAt, answered_at AS answeredAt`;

/** @returns {QuestionRow | null} */
function asQuestion(row) {
  if (!row) return null;
  const { promptJson, optionsJson, contextJson, answerJson, ...rest } = row;
  const parse = (json, fallback) => { try { return JSON.parse(json) ?? fallback; } catch { return fallback; } };
  return {
    ...rest, prompt: JSON.parse(promptJson), options: parse(optionsJson, []), context: parse(contextJson, {}),
    answer: answerJson === null ? null : JSON.parse(answerJson),
  };
}

/** @param {Sqlite} db */
export function createQuestionStore(db) {
  return {
    /**
     * @param {{conversationId: string, messageId?: string | null, prompt: string, options?: string[],
     *   context?: Record<string, any>, id?: string, createdAt?: number}} input
     */
    async saveQuestion({ conversationId, messageId = null, prompt, options = [], context = {},
      id = crypto.randomUUID(), createdAt = Date.now() }) {
      const [row] = await db.write(`
        INSERT INTO questions (id, conversation_id, message_id, prompt, options_json, context_json, created_at)
        VALUES (:id, :conversationId, :messageId, :prompt, :options, :context, :createdAt)
        RETURNING ${columns};`, {
        id, conversationId, messageId, prompt, options: JSON.stringify(options), context: JSON.stringify(context), createdAt,
      });
      return asQuestion(row);
    },

    /** @param {string} conversationId */
    async listQuestions(conversationId) {
      const rows = await db.query(`SELECT ${columns} FROM questions WHERE conversation_id = :conversationId
        ORDER BY created_at, rowid;`, { conversationId });
      return rows.map(asQuestion);
    },

    /** Conversations with an unanswered question; their queues stay on hold. */
    async listPendingQuestionChats() {
      const rows = await db.query(`SELECT DISTINCT conversation_id AS id FROM questions WHERE status = 'pending';`);
      return rows.map(row => row.id);
    },

    /**
     * Mark a question answered and queue the follow-up turn in one transaction.
     * A second answer finds the question already answered and returns null.
     * @param {string} id @param {string} answer
     * @param {import('./queue.js').QueueInput} followUp Continuation in the same session, ahead of other messages.
     */
    async answerQuestion(id, answer, followUp) {
      const params = queueParams({ ...followUp, kind: 'answer', priority: 1 });
      const [row] = await db.transaction(`
        UPDATE questions SET status = 'answered', answer = :answer, answered_at = :createdAt, answer_queue_id = :queueId
        WHERE id = :questionId AND status = 'pending';
        ${insertQueueSql}
        WHERE EXISTS (SELECT 1 FROM questions WHERE id = :questionId AND answer_queue_id = :queueId);
        SELECT ${queueColumns} FROM turn_queue WHERE id = :queueId;`, { ...params, questionId: id, answer });
      return asQueueItem(row);
    },

    /** @param {string} id */
    async dismissQuestion(id) {
      const rows = await db.write(`UPDATE questions SET status = 'dismissed', answered_at = :now
        WHERE id = :id AND status = 'pending' RETURNING id;`, { id, now: Date.now() });
      return rows.length > 0;
    },
  };
}
