// Schema migration 004, inlined as a module so the published desktop app needs no fetch of .sql files.
export default `
-- Session memory: append-only log per conversation. Edits and deletes are new
-- 'correction' rows; only pending rows (never sent to an agent) are removed in place.
CREATE TABLE session_memories (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'correction', 'apply')),
  target_id TEXT,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active')),
  origin TEXT NOT NULL CHECK (origin IN ('auto', 'manual')),
  suggested_scope TEXT CHECK (suggested_scope IS NULL OR suggested_scope IN ('project', 'global')),
  created_at INTEGER NOT NULL
);

CREATE INDEX session_memories_by_conversation ON session_memories(conversation_id);
`;
