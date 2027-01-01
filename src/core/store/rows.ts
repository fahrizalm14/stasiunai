// Raw SQLite rows after every migration, with the column names of the tables. Type-only.
// Queries that alias columns to camelCase or parse JSON return their own mapped types.

/** SQLite has no boolean type: flags are stored as 0 or 1. */
export type Flag = 0 | 1;
/** Unix time in milliseconds. */
export type Timestamp = number;
/** Serialized JSON; parse it and validate the result as `unknown`. */
export type JsonText = string;

export interface SchemaVersionRow {
  version: number;
}

export interface ProjectRow {
  id: string;
  name: string;
  path: string;
  remote: Flag;
  default_agent: string | null;
  default_model: string | null;
  default_effort: string | null;
  permission: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  archived: Flag;
  worktree_policy: 'ask' | 'auto';
  setup_command: string | null;
  worktree_carry: Flag;
  pinned: Flag;
}

export interface ConversationRow {
  id: string;
  project_id: string | null;
  title: string;
  pinned: Flag;
  archived: Flag;
  created_at: Timestamp;
  updated_at: Timestamp;
  auto_title: Flag;
  worktree_path: string | null;
  worktree_base: string | null;
  worktree_repo: string | null;
  folder_path: string | null;
  permission: 'read-only' | 'edit' | 'full' | 'ask' | null;
  git_base_head: string | null;
}

export interface AgentSessionRow {
  id: string;
  conversation_id: string;
  agent: string;
  session_id: string;
  model: string | null;
  effort: string | null;
  remote: Flag;
  started_at: Timestamp;
  ended_at: Timestamp | null;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  agent_session_id: string | null;
  role: string;
  agent: string | null;
  model: string | null;
  effort: string | null;
  text: string;
  usage_json: JsonText | null;
  status: string;
  created_at: Timestamp;
  answer_offset: number | null;
  meta_json: JsonText | null;
}

export interface MessageStepRow {
  message_id: string;
  position: number;
  step_json: JsonText;
}

export interface SettingRow {
  key: string;
  value_json: JsonText;
}

export interface ArtifactRow {
  id: string;
  conversation_id: string;
  path: string;
  kind: string;
  version: number;
  created_at: Timestamp;
  artifact_key: string | null;
  project_id: string | null;
  snapshot_path: string | null;
  digest: string | null;
}

export interface HandoffRow {
  id: string;
  conversation_id: string;
  kind: 'switch' | 'return';
  from_agent: string | null;
  to_agent: string;
  to_model: string | null;
  summary: string;
  upto_message_id: string;
  created_at: Timestamp;
  reusable: Flag;
}

export interface SessionMemoryRow {
  id: string;
  conversation_id: string;
  kind: 'fact' | 'correction' | 'apply';
  target_id: string | null;
  text: string;
  status: 'pending' | 'active';
  origin: 'auto' | 'manual';
  suggested_scope: 'project' | 'global' | null;
  created_at: Timestamp;
  memory_snapshot: string | null;
}

export interface ConversationFileRow {
  conversation_id: string;
  path: string;
}

export interface WorkspaceCleanupRow {
  path: string;
}

export interface AgentContextRow {
  conversation_id: string;
  agent: string;
  session_id: string;
  instruction_version: number;
  memory_snapshot: string;
  delivered: Flag;
}

export interface TurnQueueRow {
  id: string;
  conversation_id: string;
  client_key: string | null;
  kind: 'message' | 'answer' | 'retry';
  priority: number;
  prompt: string;
  title_text: string | null;
  files_json: JsonText;
  agent: string;
  model: string | null;
  effort: string | null;
  permission: string | null;
  cwd: string;
  remote: Flag;
  status: 'queued' | 'running' | 'done' | 'error' | 'stopped' | 'interrupted' | 'cancelled';
  assistant_message_id: string | null;
  created_at: Timestamp;
  started_at: Timestamp | null;
  ended_at: Timestamp | null;
  network_access: Flag;
  mcp_access: Flag;
}

export interface QuestionRow {
  id: string;
  conversation_id: string;
  message_id: string | null;
  prompt: string;
  options_json: JsonText;
  context_json: JsonText;
  status: 'pending' | 'answered' | 'dismissed';
  answer: string | null;
  answer_queue_id: string | null;
  created_at: Timestamp;
  answered_at: Timestamp | null;
}

export interface QuotaSnapshotRow {
  provider: string;
  account: string;
  model_group: string;
  window_kind: string;
  remaining: number | null;
  resets_at: string | null;
  status: string | null;
  window_minutes: number | null;
  limit_id: string | null;
  source: string;
  observed_at: Timestamp;
  received_at: Timestamp;
}
