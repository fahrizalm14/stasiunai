// Schema migration 007: persistent turn queue, interactive questions, per-chat worktrees, quota snapshots.
export default `
CREATE TABLE turn_queue (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  client_key TEXT UNIQUE,
  kind TEXT NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'answer', 'retry')),
  priority INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL,
  title_text TEXT,
  files_json TEXT NOT NULL DEFAULT '[]',
  agent TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  permission TEXT,
  cwd TEXT NOT NULL,
  remote INTEGER NOT NULL DEFAULT 0 CHECK (remote IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'done', 'error', 'stopped', 'interrupted', 'cancelled')),
  assistant_message_id TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE INDEX turn_queue_by_status ON turn_queue(status, conversation_id, priority DESC, created_at);

ALTER TABLE messages ADD COLUMN meta_json TEXT;

CREATE TABLE questions (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id TEXT,
  prompt TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  context_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'dismissed')),
  answer TEXT,
  answer_queue_id TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX questions_by_conversation ON questions(conversation_id, status);

ALTER TABLE conversations ADD COLUMN worktree_path TEXT;
ALTER TABLE conversations ADD COLUMN worktree_base TEXT;
ALTER TABLE conversations ADD COLUMN worktree_repo TEXT;

CREATE TABLE quota_snapshots (
  provider TEXT NOT NULL,
  account TEXT NOT NULL DEFAULT '',
  model_group TEXT NOT NULL,
  window_kind TEXT NOT NULL,
  remaining REAL,
  resets_at TEXT,
  status TEXT,
  window_minutes INTEGER,
  limit_id TEXT,
  source TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (provider, account, model_group, window_kind)
);
`;
