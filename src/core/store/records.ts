// camelCase records returned by the repository, plus the input shapes that write into them.
// Raw snake_case rows live in rows.ts; the *Select types here describe the aliased SELECT lists in repo.ts.

import type { RecordedStep } from '../types.js';
import type { Flag, Timestamp } from './rows.js';

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  internalPath?: string | null;
  legacyExtensionRoot?: string | null;
  remote: boolean;
  pinned: boolean;
  archived: boolean;
  defaultAgent: string | null;
  defaultModel: string | null;
  defaultEffort: string | null;
  permission: string | null;
  worktreePolicy: 'ask' | 'auto';
  worktreeCarryChanges: boolean;
  setupCommand: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Project columns as SQLite returns them: flags are still 0 or 1. */
export interface ProjectSelect extends Omit<ProjectRecord, 'remote' | 'pinned' | 'archived' | 'worktreeCarryChanges'> {
  remote: Flag;
  pinned: Flag;
  archived: Flag;
  worktreeCarryChanges: Flag;
}

export interface ConversationRecord {
  id: string;
  projectId: string | null;
  title: string;
  pinned: boolean;
  archived: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  worktreePath: string | null;
  worktreeBase: string | null;
  worktreeRepo: string | null;
  folderPath: string | null;
  permission: string | null;
  gitBaseHead: string | null;
}

export interface ConversationSelect extends Omit<ConversationRecord, 'pinned' | 'archived'> {
  pinned: Flag;
  archived: Flag;
}

export interface AgentSessionRecord {
  id: string;
  conversationId: string;
  agent: string;
  sessionId: string;
  model: string | null;
  effort: string | null;
  remote: boolean;
  startedAt: Timestamp;
  endedAt: Timestamp | null;
}

export interface AgentSessionSelect extends Omit<AgentSessionRecord, 'remote'> {
  remote: Flag;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  agentSessionId: string | null;
  role: string;
  agent: string | null;
  model: string | null;
  effort: string | null;
  text: string;
  /** Steps in the order they were recorded. Unreadable stored data becomes an empty list. */
  steps: RecordedStep[];
  /** Usage stays `unknown` until a consumer checks its shape. */
  usage: unknown;
  status: string;
  createdAt: Timestamp;
  answerOffset?: number;
  meta?: Record<string, unknown>;
  codexSessionId?: string | null;
}

export interface CompactionRecord {
  agent: string;
  lastMessageId?: string;
  summary?: string;
  createdAt?: Timestamp;
  body?: string;
  uptoMessageId?: string;
}

/** Fields that can be written to a project. Missing keys keep their stored value. */
export interface ProjectFields {
  name?: string;
  path?: string;
  remote?: boolean;
  pinned?: boolean;
  archived?: boolean;
  defaultAgent?: string | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  permission?: string | null;
  worktreePolicy?: 'ask' | 'auto';
  worktreeCarryChanges?: boolean;
  setupCommand?: string | null;
}

/** Fields that can be written to a conversation. Missing keys keep their stored value. */
export interface ConversationFields {
  folderPath?: string | null;
  projectId?: string | null;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  worktreePath?: string | null;
  worktreeBase?: string | null;
  worktreeRepo?: string | null;
  gitBaseHead?: string | null;
  permission?: string | null;
}

export interface SessionInput {
  conversationId: string;
  agent: string;
  sessionId: string;
  model?: string | null;
  effort?: string | null;
  remote?: boolean;
  startedAt?: Timestamp;
  endedAt?: Timestamp | null;
  id?: string;
}

export interface MessageFields {
  agentSessionId?: string | null;
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
  text?: string;
  steps?: RecordedStep[] | null;
  usage?: unknown;
  status?: string;
  meta?: Record<string, unknown> | null;
}

export interface MessageInput extends MessageFields {
  conversationId: string;
  role: string;
  id?: string;
  createdAt?: Timestamp;
}

export interface ProjectFolderRecord {
  id: string;
  projectId: string;
  name: string;
  path: string;
  canonicalPath: string;
  position: number;
  primary: boolean;
}

export interface ChatWorkingLocation {
  folderId: string | null;
  originPath: string;
  detached?: boolean;
  workingPath: string;
  mode: 'local' | 'worktree';
  position: number;
  sourceBranch: string | null;
  gitBaseHead: string | null;
  worktreePath: string | null;
  /** Legacy snapshots are looked up using the original worktree path. */
  snapshotRef: string | null;
  pullRequestUrls: string[];
  activeBranch?: string | null;
}
