export default `
CREATE TABLE detached_chat_folders (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  origin_path TEXT NOT NULL,
  PRIMARY KEY (conversation_id, origin_path)
);

-- Persisting an implicit origin as an explicit path must preserve the existing Git metadata.
DROP TRIGGER chat_folders_update;
CREATE TRIGGER chat_folders_update AFTER UPDATE OF project_id, folder_path, worktree_path, worktree_repo ON conversations
WHEN (NEW.project_id IS NOT OLD.project_id AND NEW.project_id IS NOT NULL)
  OR (NEW.folder_path IS NOT OLD.folder_path AND NOT (
    NULLIF(OLD.folder_path, '') IS NULL AND NEW.folder_path IS NOT NULL AND EXISTS (
      SELECT 1 FROM chat_folders WHERE conversation_id = NEW.id AND position = 0 AND origin_path = NEW.folder_path
    )
  ))
  OR NEW.worktree_path IS NOT OLD.worktree_path OR NEW.worktree_repo IS NOT OLD.worktree_repo
BEGIN
  DELETE FROM chat_folders WHERE conversation_id = NEW.id AND legacy = 1;
  INSERT INTO chat_folders (conversation_id, folder_id, origin_path, working_path,
    mode, position, git_base_head, worktree_path, snapshot_ref, legacy)
  SELECT conversation_id, folder_id, origin_path, working_path, mode, 0,
    git_base_head, worktree_path, worktree_path, 1 FROM legacy_chat_locations
  WHERE conversation_id = NEW.id AND working_path IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM chat_folders WHERE conversation_id = NEW.id AND legacy = 0);
END;

CREATE TRIGGER chat_folders_membership AFTER INSERT ON chat_folders
WHEN NEW.folder_id IS NULL
BEGIN
  UPDATE chat_folders SET folder_id = (
    SELECT f.id FROM project_folders f JOIN conversations c ON c.project_id = f.project_id
    WHERE c.id = NEW.conversation_id AND f.path = NEW.origin_path
  ) WHERE conversation_id = NEW.conversation_id AND position = NEW.position;
END;
`;
