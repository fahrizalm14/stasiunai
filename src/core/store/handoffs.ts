import type { SqliteClient } from './sqlite.js';

export type HandoffKind = 'switch' | 'return';

export interface Handoff {
  id: string;
  conversationId: string;
  kind: HandoffKind;
  fromAgent: string | null;
  toAgent: string;
  toModel: string | null;
  summary: string;
  uptoMessageId: string;
  createdAt: number;
}

export interface HandoffInput {
  id?: string;
  conversationId: string;
  kind: HandoffKind;
  fromAgent?: string | null;
  toAgent: string;
  toModel?: string | null;
  summary: string;
  uptoMessageId: string;
  createdAt?: number;
  reusable?: boolean;
}

const columns = `id, conversation_id AS conversationId, kind, from_agent AS fromAgent, to_agent AS toAgent,
  to_model AS toModel, summary, upto_message_id AS uptoMessageId, created_at AS createdAt`;

export function createHandoffStore(db: SqliteClient) {
  return {
    async addHandoff({
      conversationId, kind, fromAgent = null, toAgent, toModel = null, summary, uptoMessageId,
      id = crypto.randomUUID(), createdAt = Date.now(), reusable = true,
    }: HandoffInput): Promise<Handoff | undefined> {
      const [row] = await db.write<Handoff>(`
        INSERT INTO handoffs (id, conversation_id, kind, from_agent, to_agent, to_model, summary, upto_message_id, created_at, reusable)
        VALUES (:id, :conversationId, :kind, :fromAgent, :toAgent, :toModel, :summary, :uptoMessageId, :createdAt, :reusable)
        RETURNING ${columns};`, { id, conversationId, kind, fromAgent, toAgent, toModel, summary, uptoMessageId, createdAt, reusable });
      return row;
    },

    /** Newest first. */
    listHandoffs(conversationId: string): Promise<Handoff[]> {
      return db.query<Handoff>(`SELECT ${columns} FROM handoffs WHERE conversation_id = :conversationId
        ORDER BY created_at DESC, rowid DESC;`, { conversationId });
    },

    async getLatestHandoff(conversationId: string, kind: HandoffKind | null = null,
      { reusableOnly = false }: { reusableOnly?: boolean } = {}): Promise<Handoff | null> {
      const [row] = await db.query<Handoff>(`SELECT ${columns} FROM handoffs WHERE conversation_id = :conversationId
        AND (:kind IS NULL OR kind = :kind) AND (:reusableOnly = 0 OR reusable = 1)
        ORDER BY created_at DESC, rowid DESC LIMIT 1;`, { conversationId, kind, reusableOnly });
      return row ?? null;
    },
  };
}
