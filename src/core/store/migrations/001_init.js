// Schema migration 001, inlined as a module so the published desktop app needs no fetch of .sql files.
export default `
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  remote INTEGER NOT NULL DEFAULT 0 CHECK (remote IN (0, 1)),
  default_agent TEXT,
  default_model TEXT,
  default_effort TEXT,
  permission TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX conversations_by_updated ON conversations(updated_at DESC);
CREATE INDEX conversations_by_project ON conversations(project_id, updated_at DESC);

CREATE TABLE agent_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  remote INTEGER NOT NULL DEFAULT 0 CHECK (remote IN (0, 1)),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE (conversation_id, agent, session_id),
  UNIQUE (conversation_id, id)
);

CREATE INDEX agent_sessions_by_latest ON agent_sessions(conversation_id, agent, started_at DESC);

CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_session_id TEXT,
  role TEXT NOT NULL,
  agent TEXT,
  model TEXT,
  effort TEXT,
  text TEXT NOT NULL DEFAULT '',
  steps_json TEXT,
  usage_json TEXT,
  status TEXT NOT NULL DEFAULT 'done',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (conversation_id, agent_session_id) REFERENCES agent_sessions(conversation_id, id)
);

CREATE INDEX messages_by_conversation ON messages(conversation_id, created_at);

CREATE TABLE settings (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX artifacts_by_conversation ON artifacts(conversation_id);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  text,
  title,
  conversation_id UNINDEXED,
  message_id UNINDEXED,
  tokenize = 'unicode61'
);

-- Keep one title-only entry so a conversation can be found before its first message.
CREATE TRIGGER conversations_fts_insert AFTER INSERT ON conversations BEGIN
  INSERT INTO messages_fts (text, title, conversation_id, message_id)
  VALUES ('', NEW.title, NEW.id, NULL);
END;

CREATE TRIGGER conversations_fts_update AFTER UPDATE OF title ON conversations
WHEN NEW.title IS NOT OLD.title BEGIN
  UPDATE messages_fts SET title = NEW.title WHERE conversation_id = NEW.id;
END;

CREATE TRIGGER conversations_fts_delete AFTER DELETE ON conversations BEGIN
  DELETE FROM messages_fts WHERE conversation_id = OLD.id;
END;

CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts (text, title, conversation_id, message_id)
  SELECT NEW.text, title, NEW.conversation_id, NEW.id FROM conversations WHERE id = NEW.conversation_id;
END;

CREATE TRIGGER messages_fts_update AFTER UPDATE OF text, conversation_id ON messages
WHEN NEW.text IS NOT OLD.text OR NEW.conversation_id IS NOT OLD.conversation_id BEGIN
  UPDATE messages_fts
  SET text = NEW.text,
      title = (SELECT title FROM conversations WHERE id = NEW.conversation_id),
      conversation_id = NEW.conversation_id
  WHERE message_id = OLD.id;
END;

CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
  DELETE FROM messages_fts WHERE message_id = OLD.id;
END;
`;
