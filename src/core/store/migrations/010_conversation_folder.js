// A chat's working folder survives reloads. Worktree chats keep their own columns instead.
export default 'ALTER TABLE conversations ADD COLUMN folder_path TEXT;';
