// Per-project worktree policy: ask before using a new worktree when the folder is busy, or do it automatically.
export default `ALTER TABLE projects ADD COLUMN worktree_policy TEXT NOT NULL DEFAULT 'ask'
  CHECK (worktree_policy IN ('ask', 'auto'));`;
