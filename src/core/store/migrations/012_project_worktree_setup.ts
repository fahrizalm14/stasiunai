// Per-project worktree setup: optional setup command and whether new worktrees carry uncommitted changes.
export default `
ALTER TABLE projects ADD COLUMN setup_command TEXT;
ALTER TABLE projects ADD COLUMN worktree_carry INTEGER NOT NULL DEFAULT 0
  CHECK (worktree_carry IN (0, 1));
`;
