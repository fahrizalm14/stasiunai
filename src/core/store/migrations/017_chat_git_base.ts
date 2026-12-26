// Schema migration 017: the commit a chat started from. The Changes panel compares a chat's files against it,
// so the base must survive restarts instead of being re-read from HEAD each time the app opens.
export default `
ALTER TABLE conversations ADD COLUMN git_base_head TEXT;
`;
