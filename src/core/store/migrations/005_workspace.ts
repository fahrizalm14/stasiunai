export default `
ALTER TABLE artifacts ADD COLUMN artifact_key TEXT;
ALTER TABLE artifacts ADD COLUMN project_id TEXT;
ALTER TABLE artifacts ADD COLUMN snapshot_path TEXT;
ALTER TABLE artifacts ADD COLUMN digest TEXT;
CREATE UNIQUE INDEX artifact_versions ON artifacts(conversation_id, artifact_key, version);

CREATE TABLE conversation_files (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  PRIMARY KEY (conversation_id, path)
);
CREATE INDEX conversation_files_by_path ON conversation_files(path);
CREATE TABLE workspace_cleanup (path TEXT PRIMARY KEY NOT NULL);

ALTER TABLE session_memories ADD COLUMN memory_snapshot TEXT;

CREATE TABLE agent_context (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  instruction_version INTEGER NOT NULL,
  memory_snapshot TEXT NOT NULL,
  delivered INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, agent, session_id)
);
`;
