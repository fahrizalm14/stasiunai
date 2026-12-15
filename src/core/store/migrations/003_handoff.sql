CREATE TABLE handoffs (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('switch', 'return')),
  from_agent TEXT,
  to_agent TEXT NOT NULL,
  to_model TEXT,
  summary TEXT NOT NULL,
  upto_message_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX handoffs_by_conversation ON handoffs(conversation_id, created_at DESC);
