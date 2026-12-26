import { asQueueItem, insertQueueSql, queueColumns, queueParams, type QueueInput, type QueueItem, type QueueSelect } from './queue.js';
import type { SqliteClient } from './sqlite.js';
import { isRecord } from './json-columns.js';

export interface QuestionRow {
  id: string;
  conversationId: string;
  messageId: string | null;
  prompt: string;
  options: string[];
  context: Record<string, unknown>;
  status: 'pending' | 'answered' | 'dismissed';
  answer: string | null;
  createdAt: number;
  answeredAt: number | null;
}

/** Raw row from `columns`: JSON columns are text and may be missing or unreadable in old data. */
interface QuestionSelect {
  id: string;
  conversationId: string;
  messageId: string | null;
  promptJson: string;
  optionsJson: string | null;
  contextJson: string | null;
  status: QuestionRow['status'];
  answerJson: string | null;
  createdAt: number;
  answeredAt: number | null;
}

const columns = `id, conversation_id AS conversationId, message_id AS messageId, json_quote(prompt) AS promptJson,
  options_json AS optionsJson, context_json AS contextJson, status, json_quote(answer) AS answerJson,
  created_at AS createdAt, answered_at AS answeredAt`;

/** Parse a JSON column as text. Returns `undefined` for NULL or unreadable text. */
function readJson(json: string | null): unknown {
  if (json === null) return undefined;
  try { return JSON.parse(json) as unknown; } catch { return undefined; }
}

function asQuestion(row: QuestionSelect | undefined): QuestionRow | null {
  if (!row) return null;
  const { promptJson, optionsJson, contextJson, answerJson, ...rest } = row;
  const options = readJson(optionsJson);
  const context = readJson(contextJson);
  return {
    ...rest,
    prompt: JSON.parse(promptJson) as string,
    options: Array.isArray(options) ? options.map(String) : [],
    context: isRecord(context) ? context : {},
    answer: answerJson === null ? null : JSON.parse(answerJson) as string,
  };
}

export interface QuestionInput {
  conversationId: string;
  messageId?: string | null;
  prompt: string;
  options?: string[];
  context?: Record<string, unknown>;
  id?: string;
  createdAt?: number;
}

export function createQuestionStore(db: SqliteClient) {
  return {
    async saveQuestion({ conversationId, messageId = null, prompt, options = [], context = {},
      id = crypto.randomUUID(), createdAt = Date.now() }: QuestionInput): Promise<QuestionRow | null> {
      const [row] = await db.write<QuestionSelect>(`
        INSERT INTO questions (id, conversation_id, message_id, prompt, options_json, context_json, created_at)
        VALUES (:id, :conversationId, :messageId, :prompt, :options, :context, :createdAt)
        RETURNING ${columns};`, {
        id, conversationId, messageId, prompt, options: JSON.stringify(options), context: JSON.stringify(context), createdAt,
      });
      return asQuestion(row);
    },

    async listQuestions(conversationId: string): Promise<QuestionRow[]> {
      const rows = await db.query<QuestionSelect>(`SELECT ${columns} FROM questions WHERE conversation_id = :conversationId
        ORDER BY created_at, rowid;`, { conversationId });
      return rows.map(row => asQuestion(row) as QuestionRow);
    },

    /** Conversations with an unanswered question; their queues stay on hold. */
    async listPendingQuestionChats(): Promise<string[]> {
      const rows = await db.query<{ id: string }>(`SELECT DISTINCT conversation_id AS id FROM questions WHERE status = 'pending';`);
      return rows.map(row => row.id);
    },

    /**
     * Mark a question answered and queue the follow-up turn in one transaction.
     * A second answer finds the question already answered and returns null.
     * The follow-up continues the same session, ahead of other messages.
     */
    async answerQuestion(id: string, answer: string, followUp: QueueInput): Promise<QueueItem | null> {
      const params = queueParams({ ...followUp, kind: 'answer', priority: 1 });
      const [row] = await db.transaction<QueueSelect>(`
        UPDATE questions SET status = 'answered', answer = :answer, answered_at = :createdAt, answer_queue_id = :queueId
        WHERE id = :questionId AND status = 'pending';
        ${insertQueueSql}
        WHERE EXISTS (SELECT 1 FROM questions WHERE id = :questionId AND answer_queue_id = :queueId);
        SELECT ${queueColumns} FROM turn_queue WHERE id = :queueId;`, { ...params, questionId: id, answer });
      return asQueueItem(row);
    },

    async dismissQuestion(id: string): Promise<boolean> {
      const rows = await db.write<{ id: string }>(`UPDATE questions SET status = 'dismissed', answered_at = :now
        WHERE id = :id AND status = 'pending' RETURNING id;`, { id, now: Date.now() });
      return rows.length > 0;
    },
  };
}
