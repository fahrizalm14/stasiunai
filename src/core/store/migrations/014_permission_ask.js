// Schema migration 014: the per-chat permission gains "ask" (Tanya). SQLite cannot change a CHECK
// constraint in place, so the table is rebuilt. The runner turns foreign keys off for this migration;
// otherwise dropping `conversations` would cascade-delete every chat's messages and sessions.
export default `
CREATE TABLE conversations_next (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  auto_title INTEGER NOT NULL DEFAULT 0 CHECK (auto_title IN (0, 1)),
  worktree_path TEXT,
  worktree_base TEXT,
  worktree_repo TEXT,
  folder_path TEXT,
  permission TEXT CHECK (permission IN ('read-only', 'edit', 'full', 'ask'))
);

INSERT INTO conversations_next (
  rowid, id, project_id, title, pinned, archived, created_at, updated_at, auto_title,
  worktree_path, worktree_base, worktree_repo, folder_path, permission
)
SELECT
  rowid, id, project_id, title, pinned, archived, created_at, updated_at, auto_title,
  worktree_path, worktree_base, worktree_repo, folder_path, permission
FROM conversations;

DROP TABLE conversations;
ALTER TABLE conversations_next RENAME TO conversations;

CREATE INDEX conversations_by_updated ON conversations(updated_at DESC);
CREATE INDEX conversations_by_project ON conversations(project_id, updated_at DESC);
CREATE INDEX conversations_by_archive ON conversations(archived, pinned DESC, updated_at DESC);
CREATE INDEX conversations_by_project_archive ON conversations(project_id, archived, pinned DESC, updated_at DESC);
`;
