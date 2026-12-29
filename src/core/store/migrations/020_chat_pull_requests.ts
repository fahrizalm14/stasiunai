export default `
CREATE TABLE conversation_pull_requests (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  host TEXT NOT NULL COLLATE NOCASE,
  owner TEXT NOT NULL COLLATE NOCASE,
  repo TEXT NOT NULL COLLATE NOCASE,
  number INTEGER NOT NULL CHECK(number > 0),
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open', 'merged', 'closed', 'draft', 'unknown')),
  synced_at INTEGER,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, host, owner, repo, number)
);
`;
