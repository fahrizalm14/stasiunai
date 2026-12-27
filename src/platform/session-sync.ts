// Shared session metadata, sync events, single-writer persistence hooks, and start-option validation.
import { parseRecord, type AgentOptions } from '../core/agents/common.js';
import type { InteractiveOptions } from '../core/agents/interactive-protocols.js';
import type { OutputChannel, SpawnOptions } from './contract.js';
import { isRecord, rpcError } from './rpc.js';

export interface SessionMeta {
  conversationId?: string;
  assistantMessageId?: string;
  agent?: string;
  prompt?: string;
}

export interface SessionOutputEvent {
  seq: number;
  channel: OutputChannel;
  data: string;
  approvalId?: string;
}

export interface SessionError {
  message: string;
  code?: string;
}

export interface ApprovalEvent {
  type?: unknown;
  id?: unknown;
}

export type SessionSyncEvent =
  | { type: 'started'; id: string; meta: SessionMeta | null }
  | { type: 'approval'; id: string; approvalId: string }
  | { type: 'approval-resolved'; id: string; approvalId: string }
  | { type: 'stopped'; id: string }
  | { type: 'exit'; id: string; code: number | null; signal: string | null; stopped: boolean }
  | { type: 'error'; id: string; error: SessionError };

/**
 * Optional host-owned persistence hook. When configured, the host is the sole SQLite writer for
 * turns started through it, so multiple attached UI clients never race writing the same row.
 */
export interface SessionPersistence {
  onStart?: (id: string, meta: SessionMeta | null) => void | Promise<void>;
  onEvent?: (id: string, event: SessionOutputEvent) => void | Promise<void>;
  onStopped?: (id: string) => void | Promise<void>;
  onExit?: (id: string, code: number | null, signal: string | null, stopped: boolean) => void | Promise<void>;
  onError?: (id: string, error: SessionError) => void | Promise<void>;
}

export interface SessionStartOptions extends SpawnOptions {
  interactive?: InteractiveOptions;
  claudeControl?: boolean;
  meta?: SessionMeta;
}

const PERMISSIONS = new Set<string>(['read-only', 'workspace-write', 'ask', 'full', 'read', 'edit']);

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw rpcError('EINVAL', `${label} harus berupa teks.`);
  return value;
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw rpcError('EINVAL', `${label} harus berupa boolean.`);
  return value;
}

function isPermission(value: string): value is NonNullable<AgentOptions['permission']> {
  return PERMISSIONS.has(value);
}

function parseEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw rpcError('EINVAL', 'Variabel env harus berupa objek.');
  const env: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') throw rpcError('EINVAL', 'Nilai env harus berupa teks.');
    env[key] = item;
  }
  return env;
}

export function parseSessionMeta(value: unknown): SessionMeta | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw rpcError('EINVAL', 'Metadata sesi harus berupa objek.');
  const conversationId = optionalString(value.conversationId, 'conversationId');
  const assistantMessageId = optionalString(value.assistantMessageId, 'assistantMessageId');
  const agent = optionalString(value.agent, 'agent');
  const prompt = optionalString(value.prompt, 'prompt');
  return {
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(assistantMessageId !== undefined ? { assistantMessageId } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

function parseInteractiveOptions(value: unknown): InteractiveOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw rpcError('EINVAL', 'Opsi interaktif harus berupa objek.');
  if (value.agent !== 'codex' && value.agent !== 'agy') throw rpcError('EINVAL', 'Agen interaktif tidak valid.');
  if (typeof value.cwd !== 'string' || typeof value.prompt !== 'string') {
    throw rpcError('EINVAL', 'cwd dan prompt sesi interaktif wajib berupa teks.');
  }
  const rawPermission = optionalString(value.permission, 'permission');
  let permission: InteractiveOptions['permission'];
  if (rawPermission !== undefined) {
    if (!isPermission(rawPermission)) {
      throw rpcError('EINVAL', 'Permission sesi interaktif tidak valid.');
    }
    permission = rawPermission;
  }
  let serverNames: string[] | undefined;
  if (value.serverNames !== undefined) {
    if (!Array.isArray(value.serverNames)) {
      throw rpcError('EINVAL', 'serverNames harus berupa daftar teks.');
    }
    serverNames = value.serverNames.map(item => {
      if (typeof item !== 'string') throw rpcError('EINVAL', 'serverNames harus berupa daftar teks.');
      return item;
    });
  }
  let servers: (Record<string, unknown> & { name: string })[] | undefined;
  if (value.servers !== undefined) {
    if (!Array.isArray(value.servers)) throw rpcError('EINVAL', 'servers harus berupa daftar objek.');
    servers = value.servers.map(item => {
      if (!isRecord(item) || typeof item.name !== 'string') throw rpcError('EINVAL', 'Entri server harus memiliki nama teks.');
      return { ...item, name: item.name };
    });
  }
  const sessionId = optionalString(value.sessionId, 'sessionId');
  const model = optionalString(value.model, 'model');
  const effort = optionalString(value.effort, 'effort');
  const artifactOutput = optionalString(value.artifactOutput, 'artifactOutput');
  const sideChat = optionalBoolean(value.sideChat, 'sideChat');
  const protectWrites = optionalBoolean(value.protectWrites, 'protectWrites');
  const networkAccess = optionalBoolean(value.networkAccess, 'networkAccess');
  const mcpAccess = optionalBoolean(value.mcpAccess, 'mcpAccess');
  return {
    agent: value.agent,
    cwd: value.cwd,
    prompt: value.prompt,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(permission !== undefined ? { permission } : {}),
    ...(sideChat !== undefined ? { sideChat } : {}),
    ...(protectWrites !== undefined ? { protectWrites } : {}),
    ...(networkAccess !== undefined ? { networkAccess } : {}),
    ...(mcpAccess !== undefined ? { mcpAccess } : {}),
    ...(artifactOutput !== undefined ? { artifactOutput } : {}),
    ...(servers !== undefined ? { servers } : {}),
    ...(serverNames !== undefined ? { serverNames } : {}),
  };
}

export function parseStartOptions(value: unknown): SessionStartOptions {
  if (value === undefined) return {};
  if (!isRecord(value)) throw rpcError('EINVAL', 'Opsi sesi harus berupa objek.');
  const cwd = optionalString(value.cwd, 'cwd');
  const env = parseEnv(value.env);
  const interactive = parseInteractiveOptions(value.interactive);
  const claudeControl = optionalBoolean(value.claudeControl, 'claudeControl');
  const meta = parseSessionMeta(value.meta);
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(interactive !== undefined ? { interactive } : {}),
    ...(claudeControl !== undefined ? { claudeControl } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };
}

export function parseApprovalEvent(data: string): ApprovalEvent | null {
  const record = parseRecord(data);
  if (!record) return null;
  return { type: record.type, id: record.id };
}
