// Per-chat permission override. NULL follows the project or global default.
export default `
ALTER TABLE conversations ADD COLUMN permission TEXT
  CHECK (permission IN ('read-only', 'edit', 'full'));
`;
