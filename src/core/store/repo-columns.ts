// Column lists, field maps, and row mappers for the repository. Kept apart from repo.ts to stay under the file-size guideline.

import { parseJsonColumn, parseMetaColumn, parseStepsColumn } from './json-columns.js';
import { stepsJsonColumn } from './message-steps.js';
import type { SqlParameters, SqlValue } from './sqlite.js';
import type {
  AgentSessionRecord,
  AgentSessionSelect,
  ConversationRecord,
  ConversationSelect,
  MessageRecord,
  ProjectRecord,
  ProjectSelect,
} from './records.js';

export const projectColumns = `id, name, path, internal_path AS internalPath, legacy_extension_root AS legacyExtensionRoot, remote, pinned, archived, default_agent AS defaultAgent,
  default_model AS defaultModel, default_effort AS defaultEffort, permission,
  worktree_policy AS worktreePolicy, worktree_carry AS worktreeCarryChanges,
  setup_command AS setupCommand, created_at AS createdAt, updated_at AS updatedAt`;
export const conversationColumns = `id, project_id AS projectId, title, pinned, archived,
  created_at AS createdAt, updated_at AS updatedAt, worktree_path AS worktreePath,
  worktree_base AS worktreeBase, worktree_repo AS worktreeRepo, folder_path AS folderPath,
  permission, git_base_head AS gitBaseHead`;
export const sessionColumns = `id, conversation_id AS conversationId, agent, session_id AS sessionId,
  model, effort, remote, started_at AS startedAt, ended_at AS endedAt`;
export const messageColumns = `id, conversation_id AS conversationId, agent_session_id AS agentSessionId,
  role, agent, model, effort, json_quote(text) AS textJson, ${stepsJsonColumn} AS stepsJson,
  usage_json AS usageJson, status, created_at AS createdAt, answer_offset AS answerOffset, meta_json AS metaJson`;

/** Patch key to column name. Only keys listed here can be updated. */
export const projectFields: Record<string, string> = {
  name: 'name', path: 'path', remote: 'remote', pinned: 'pinned', archived: 'archived', defaultAgent: 'default_agent',
  defaultModel: 'default_model', defaultEffort: 'default_effort', permission: 'permission',
  worktreePolicy: 'worktree_policy', worktreeCarryChanges: 'worktree_carry', setupCommand: 'setup_command',
};
export const conversationFields: Record<string, string> = {
  projectId: 'project_id', title: 'title', pinned: 'pinned', archived: 'archived',
  worktreePath: 'worktree_path', worktreeBase: 'worktree_base', worktreeRepo: 'worktree_repo',
  folderPath: 'folder_path', permission: 'permission', gitBaseHead: 'git_base_head',
};
export const sessionFields: Record<string, string> = {
  model: 'model', effort: 'effort', remote: 'remote', endedAt: 'ended_at',
};
export const messageFields: Record<string, string> = {
  agentSessionId: 'agent_session_id', agent: 'agent', model: 'model', effort: 'effort',
  text: 'text', usageJson: 'usage_json', status: 'status', metaJson: 'meta_json',
};

/**
 * Build SET clauses for the keys present in patch (undefined values are skipped).
 * Column names come from the fixed maps above; values are bound as parameters.
 */
export function updateFields(
  fields: Record<string, string>,
  patch: object,
): { assignments: string[]; params: SqlParameters } {
  // Interface-typed inputs have no index signature, so read them as a plain record here.
  const values = patch as Record<string, unknown>;
  const assignments: string[] = [];
  const params: SqlParameters = {};
  for (const [name, column] of Object.entries(fields)) {
    const value = values[name];
    if (value === undefined) continue;
    assignments.push(`${column} = :${name}`);
    // Every mapped field holds a scalar: text, number, boolean, or null.
    params[name] = value as SqlValue;
  }
  return { assignments, params };
}

export function asProject(row: ProjectSelect | undefined): ProjectRecord | null {
  if (!row) return null;
  return {
    ...row,
    remote: Boolean(row.remote),
    pinned: Boolean(row.pinned),
    archived: Boolean(row.archived),
    worktreeCarryChanges: Boolean(row.worktreeCarryChanges),
  };
}

export function asConversation(row: ConversationSelect | undefined): ConversationRecord | null {
  if (!row) return null;
  return { ...row, pinned: Boolean(row.pinned), archived: Boolean(row.archived) };
}

export function asAgentSession(row: AgentSessionSelect | undefined): AgentSessionRecord | null {
  return row ? { ...row, remote: Boolean(row.remote) } : null;
}

/** Message columns as selected. The JSON text columns are parsed by asMessage. */
export interface MessageSelect extends Omit<MessageRecord, 'text' | 'steps' | 'usage' | 'meta' | 'answerOffset'> {
  textJson: string;
  stepsJson: string | null;
  usageJson: string | null;
  metaJson: string | null;
  answerOffset: number | null;
}

export function asMessage(row: MessageSelect | undefined): MessageRecord | null {
  if (!row) return null;
  const { textJson, stepsJson, usageJson, answerOffset, metaJson, ...message } = row;
  const meta = parseMetaColumn(metaJson);
  // json_quote preserves embedded NULs that the shell's -json text formatter truncates.
  return {
    ...message,
    ...(typeof answerOffset === 'number' && Number.isSafeInteger(answerOffset) ? { answerOffset } : {}),
    text: JSON.parse(textJson) as string,
    steps: parseStepsColumn(stepsJson),
    usage: parseJsonColumn(usageJson) ?? null,
    ...(meta ? { meta } : {}),
  };
}
