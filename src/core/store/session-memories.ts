import type { SqliteClient } from './sqlite.js';

export interface SessionMemoryRow {
  id: string;
  seq: number;
  conversationId: string;
  kind: 'fact' | 'correction' | 'apply';
  targetId: string | null;
  text: string;
  status: 'pending' | 'active';
  origin: 'auto' | 'manual';
  suggestedScope: 'project' | 'global' | null;
  createdAt: number;
  memorySnapshot?: string | null;
}

export interface SessionMemoryInput {
  conversationId: string;
  text: string;
  id?: string;
  kind?: SessionMemoryRow['kind'];
  targetId?: string | null;
  status?: SessionMemoryRow['status'];
  origin?: SessionMemoryRow['origin'];
  suggestedScope?: SessionMemoryRow['suggestedScope'];
  createdAt?: number;
  memorySnapshot?: string | null;
}

const columns = `id, rowid AS seq, conversation_id AS conversationId, kind, target_id AS targetId, text, status,
  origin, suggested_scope AS suggestedScope, created_at AS createdAt, memory_snapshot AS memorySnapshot`;

/** Append-only session memory log (see migration 004). */
export function createSessionMemoryStore(db: SqliteClient) {
  return {
    async addSessionMemory({
      conversationId, text, kind = 'fact', targetId = null, status = 'active', origin = 'manual',
      suggestedScope = null, id = crypto.randomUUID(), createdAt = Date.now(), memorySnapshot = null,
    }: SessionMemoryInput): Promise<SessionMemoryRow> {
      const [row] = await db.write<SessionMemoryRow>(`
        INSERT INTO session_memories (id, conversation_id, kind, target_id, text, status, origin, suggested_scope, created_at, memory_snapshot)
        VALUES (:id, :conversationId, :kind, :targetId, :text, :status, :origin, :suggestedScope, :createdAt, :memorySnapshot)
        RETURNING ${columns};`, { id, conversationId, kind, targetId, text, status, origin, suggestedScope, createdAt, memorySnapshot });
      return row;
    },

    /** Oldest first (append order). */
    listSessionMemories(conversationId: string): Promise<SessionMemoryRow[]> {
      return db.query<SessionMemoryRow>(`SELECT ${columns} FROM session_memories WHERE conversation_id = :conversationId
        ORDER BY rowid;`, { conversationId });
    },

    /** Append a removal only if the fact still contains the text the operation created. */
    async removeSessionFactIfUnchanged(conversationId: string, targetId: string, expectedText: string): Promise<boolean> {
      const rows = await db.write<{ id: string }>(`
        INSERT INTO session_memories (id, conversation_id, kind, target_id, text, status, origin, created_at)
        SELECT :id, :conversationId, 'correction', :targetId, '', 'active', 'manual', :now
        FROM session_memories AS fact
        WHERE fact.id = :targetId AND fact.conversation_id = :conversationId
          AND fact.kind = 'fact' AND fact.status = 'active'
          AND fact.text = :expectedText AND NOT EXISTS (SELECT 1 FROM session_memories AS revision
            WHERE revision.conversation_id = :conversationId AND revision.kind = 'correction'
              AND revision.target_id = :targetId)
        RETURNING id;`, { conversationId, targetId, expectedText, id: crypto.randomUUID(), now: Date.now() });
      return rows.length > 0;
    },

    /** Only pending rows can be removed in place: they were never sent to an agent. */
    async deletePendingSessionMemory(id: string): Promise<boolean> {
      const rows = await db.write<{ id: string }>(`DELETE FROM session_memories WHERE id = :id AND status = 'pending' RETURNING id;`, { id });
      return rows.length > 0;
    },
  };
}
