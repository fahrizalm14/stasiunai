// Schema migration 002, inlined as a module so the published desktop app needs no fetch of .sql files.
export default `
DROP TRIGGER conversations_fts_insert;
DROP TRIGGER conversations_fts_update;
DROP TRIGGER conversations_fts_delete;
DROP TRIGGER messages_fts_insert;
DROP TRIGGER messages_fts_update;
DROP TRIGGER messages_fts_delete;
DROP TABLE messages_fts;

CREATE VIRTUAL TABLE conversations_fts USING fts5(title, tokenize = 'unicode61');
CREATE VIRTUAL TABLE messages_fts USING fts5(text, tokenize = 'unicode61');
INSERT INTO conversations_fts (rowid, title) SELECT rowid, title FROM conversations;
INSERT INTO messages_fts (rowid, text) SELECT rowid, text FROM messages;

CREATE INDEX conversations_by_archive
  ON conversations(archived, pinned DESC, updated_at DESC);
CREATE INDEX conversations_by_project_archive
  ON conversations(project_id, archived, pinned DESC, updated_at DESC);

ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));
ALTER TABLE conversations ADD COLUMN auto_title INTEGER NOT NULL DEFAULT 0 CHECK (auto_title IN (0, 1));
UPDATE conversations
SET auto_title = 1
WHERE title = 'Percakapan baru'
  AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = conversations.id AND role = 'user');
`;
