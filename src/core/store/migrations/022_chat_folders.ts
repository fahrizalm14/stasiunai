// The legacy columns still receive updates from the single-folder worktree and session flows.
const copyLegacyLocations = (where: string) => `
  INSERT INTO chat_folders (conversation_id, folder_id, origin_path, working_path,
    mode, position, git_base_head, worktree_path, snapshot_ref, legacy)
  SELECT conversation_id, folder_id, origin_path, working_path, mode, 0,
    git_base_head, worktree_path, worktree_path, 1 FROM legacy_chat_locations
  WHERE working_path IS NOT NULL AND (${where});
`;

export default `
ALTER TABLE projects ADD COLUMN internal_path TEXT;
ALTER TABLE projects ADD COLUMN legacy_extension_root TEXT;
UPDATE projects SET
  internal_path = COALESCE((SELECT json_extract(value, '$.internalPath') FROM json_each(:projects)
    WHERE json_extract(value, '$.id') = projects.id), :projectsRoot || '/' || id),
  legacy_extension_root = (SELECT json_extract(value, '$.legacyRoot') FROM json_each(:projects)
    WHERE json_extract(value, '$.id') = projects.id);

CREATE TABLE project_folders (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  canonical_path TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position >= 0),
  is_primary INTEGER NOT NULL CHECK(is_primary IN (0, 1)),
  UNIQUE(project_id, canonical_path)
);
CREATE UNIQUE INDEX project_folders_primary ON project_folders(project_id) WHERE is_primary = 1;

CREATE TABLE chat_folders (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  folder_id TEXT REFERENCES project_folders(id) ON DELETE SET NULL,
  origin_path TEXT NOT NULL,
  working_path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('local', 'worktree')),
  position INTEGER NOT NULL CHECK(position >= 0),
  source_branch TEXT,
  git_base_head TEXT,
  worktree_path TEXT,
  snapshot_ref TEXT,
  legacy INTEGER NOT NULL DEFAULT 0 CHECK(legacy IN (0, 1)),
  PRIMARY KEY(conversation_id, position),
  UNIQUE(conversation_id, folder_id)
);

INSERT INTO project_folders (id, project_id, name, path, canonical_path, position, is_primary)
SELECT 'primary:' || p.id, p.id, COALESCE(locations.name, p.path), COALESCE(locations.path, p.path),
  COALESCE(locations.canonicalPath, p.path), 0, 1
FROM projects p LEFT JOIN (
  SELECT json_extract(value, '$.source') AS source, json_extract(value, '$.name') AS name,
    json_extract(value, '$.path') AS path, json_extract(value, '$.canonicalPath') AS canonicalPath
  FROM json_each(:locations)
) locations ON locations.source = p.path WHERE p.path <> '';

CREATE VIEW legacy_chat_locations AS
SELECT c.id AS conversation_id,
  CASE WHEN f.path = COALESCE(NULLIF(c.folder_path, ''), NULLIF(c.worktree_repo, ''), f.path)
    THEN f.id END AS folder_id,
  COALESCE(NULLIF(c.folder_path, ''), NULLIF(c.worktree_repo, ''), f.path, c.worktree_path, p.internal_path || '/workspace') AS origin_path,
  COALESCE(NULLIF(c.worktree_path, ''), NULLIF(c.folder_path, ''), f.path, p.internal_path || '/workspace') AS working_path,
  CASE WHEN NULLIF(c.worktree_path, '') IS NULL THEN 'local' ELSE 'worktree' END AS mode,
  COALESCE(c.git_base_head, c.worktree_base) AS git_base_head, NULLIF(c.worktree_path, '') AS worktree_path
FROM conversations c LEFT JOIN projects p ON p.id = c.project_id
LEFT JOIN project_folders f ON f.project_id = c.project_id AND f.is_primary = 1;

${copyLegacyLocations('1')}

CREATE TRIGGER chat_folders_insert AFTER INSERT ON conversations BEGIN
  ${copyLegacyLocations('conversation_id = NEW.id')}
END;
CREATE TRIGGER chat_folders_update AFTER UPDATE OF project_id, folder_path, worktree_path, worktree_repo ON conversations
WHEN (NEW.project_id IS NOT OLD.project_id AND NEW.project_id IS NOT NULL)
  OR NEW.folder_path IS NOT OLD.folder_path OR NEW.worktree_path IS NOT OLD.worktree_path
  OR NEW.worktree_repo IS NOT OLD.worktree_repo
BEGIN
  DELETE FROM chat_folders WHERE conversation_id = NEW.id AND legacy = 1;
  ${copyLegacyLocations('conversation_id = NEW.id AND NOT EXISTS (SELECT 1 FROM chat_folders WHERE conversation_id = NEW.id AND legacy = 0)')}
END;
CREATE TRIGGER chat_folders_base AFTER UPDATE OF git_base_head, worktree_base ON conversations BEGIN
  UPDATE chat_folders SET git_base_head = COALESCE(NEW.git_base_head, NEW.worktree_base)
  WHERE conversation_id = NEW.id AND legacy = 1;
END;

ALTER TABLE conversation_pull_requests ADD COLUMN folder_origin_path TEXT;
UPDATE conversation_pull_requests SET folder_origin_path = (SELECT origin_path FROM chat_folders f WHERE f.conversation_id = conversation_pull_requests.conversation_id)
WHERE EXISTS (SELECT 1 FROM chat_folders f WHERE f.conversation_id = conversation_pull_requests.conversation_id);
CREATE TRIGGER chat_folders_pull_request AFTER INSERT ON conversation_pull_requests
WHEN NEW.folder_origin_path IS NULL AND
  (SELECT count(*) FROM chat_folders WHERE conversation_id = NEW.conversation_id) = 1
BEGIN
  UPDATE conversation_pull_requests SET folder_origin_path = (
    SELECT origin_path FROM chat_folders WHERE conversation_id = NEW.conversation_id
  ) WHERE rowid = NEW.rowid;
END;
`;
