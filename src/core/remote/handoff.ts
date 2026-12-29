// Shared validation helpers for file-based Remote host handoff under ~/.stasiunai/remote/.
// Keeps dev/remote-host.ts decoupled from SQLite (single-writer safe) and ensures no pairing
// or device tokens are written to pending-pairing.json.
import type { ReconnectEvent } from './background-service.js';
import type { HostCommand, HostConversationSummary, HostWorkspaceSnapshot } from './host-manager.js';

export type PendingPairingStatus = 'pending' | 'approve_requested' | 'reject_requested';

export interface PendingPairingHandoff {
  challengeId: string;
  deviceName: string;
  expiresAt: number;
  status: PendingPairingStatus;
  updatedAt: number;
}

export interface QueuedRemoteCommand {
  id: string;
  deviceId: string;
  command: HostCommand;
  createdAt: number;
}

export const MAX_QUEUED_COMMANDS = 100;
export const MAX_SYNC_EVENTS = 250;

export function createEmptyWorkspaceSnapshot(hostName: string): HostWorkspaceSnapshot {
  return {
    projects: [],
    conversations: [],
    cliStatus: {},
    settings: {
      defaultAgent: 'claude',
      defaultCwd: '~',
      hostName,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Optional sidebar fields; anything malformed is dropped so older hosts keep working. */
function parseConversationExtras(raw: Record<string, unknown>): Partial<HostConversationSummary> {
  const status = isRecord(raw.status) ? raw.status : null;
  return {
    ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
    ...(typeof raw.pinned === 'boolean' ? { pinned: raw.pinned } : {}),
    ...(typeof raw.running === 'boolean' ? { running: raw.running } : {}),
    ...(typeof raw.agent === 'string' ? { agent: raw.agent } : {}),
    ...(status && typeof status.label === 'string' && typeof status.tone === 'string'
      ? { status: { label: status.label, tone: status.tone } } : {}),
  };
}

/** Validate a read-only workspace snapshot exported by the active StasiunAI app. */
export function parseWorkspaceSnapshot(raw: string | null, fallbackHostName: string): HostWorkspaceSnapshot {
  const empty = createEmptyWorkspaceSnapshot(fallbackHostName);
  if (!raw) return empty;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return empty;
    const projects = Array.isArray(parsed.projects)
      ? parsed.projects
        .filter((p): p is { id: string; name: string; path: string } =>
          isRecord(p) && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.path === 'string',
        )
        .map(p => ({ id: p.id, name: p.name, path: p.path }))
      : [];
    const conversations = Array.isArray(parsed.conversations)
      ? parsed.conversations
        .filter((c): c is { id: string; title: string; projectId?: string | null } =>
          isRecord(c)
          && typeof c.id === 'string'
          && typeof c.title === 'string'
          && (c.projectId === undefined || c.projectId === null || typeof c.projectId === 'string'),
        )
        .map(c => ({
          id: c.id,
          title: c.title,
          ...(c.projectId !== undefined ? { projectId: c.projectId } : {}),
          ...parseConversationExtras(c as unknown as Record<string, unknown>),
        }))
      : [];
    const cliStatus: HostWorkspaceSnapshot['cliStatus'] = {};
    if (isRecord(parsed.cliStatus)) {
      for (const [key, value] of Object.entries(parsed.cliStatus)) {
        if (!isRecord(value) || typeof value.installed !== 'boolean') continue;
        cliStatus[key] = {
          installed: value.installed,
          ...(typeof value.version === 'string' || value.version === null ? { version: value.version } : {}),
        };
      }
    }
    const settingsObj = isRecord(parsed.settings) ? parsed.settings : {};
    return {
      projects,
      conversations,
      cliStatus,
      settings: {
        defaultAgent: typeof settingsObj.defaultAgent === 'string' ? settingsObj.defaultAgent : empty.settings.defaultAgent,
        defaultCwd: typeof settingsObj.defaultCwd === 'string' ? settingsObj.defaultCwd : empty.settings.defaultCwd,
        ...(settingsObj.fileTransfers === true ? { fileTransfers: true } : {}),
        ...(settingsObj.manageChats === true ? { manageChats: true } : {}),
        hostName: typeof settingsObj.hostName === 'string' ? settingsObj.hostName : fallbackHostName,
      },
    };
  } catch {
    return empty;
  }
}

/** Validate a token-free pending pairing approval handoff record. */
export function parsePendingPairingHandoff(raw: string | null): PendingPairingHandoff | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const challengeId = typeof parsed.challengeId === 'string' ? parsed.challengeId.trim() : '';
    const deviceName = typeof parsed.deviceName === 'string' ? parsed.deviceName.trim().slice(0, 80) : '';
    const expiresAt = typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? parsed.expiresAt : 0;
    const updatedAt = typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : Date.now();
    const status = parsed.status;
    if (
      !challengeId
      || !deviceName
      || !expiresAt
      || (status !== 'pending' && status !== 'approve_requested' && status !== 'reject_requested')
    ) {
      return null;
    }
    return { challengeId, deviceName, expiresAt, status, updatedAt };
  } catch {
    return null;
  }
}

export function isValidHostCommand(value: unknown): value is HostCommand {
  if (!isRecord(value)) return false;
  const type = value.type;
  const validType = type === 'send_message'
    || type === 'stop_turn'
    || type === 'approve'
    || type === 'deny'
    || type === 'update_settings'
    || type === 'open_conversation'
    || type === 'new_chat'
    || type === 'set_model'
    || type === 'queue_action'
    || type === 'set_permission' || type === 'refresh_quota' || type === 'retry_message'
    || type === 'rename_chat' || type === 'pin_chat' || type === 'archive_chat' || type === 'open_artifact' || type === 'browser_snapshot';
  return validType && isRecord(value.payload);
}

/** Validate queued Remote commands handed from dev/remote-host.ts to the active app. */
export function parseQueuedRemoteCommands(raw: string | null): QueuedRemoteCommand[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is QueuedRemoteCommand =>
        isRecord(item)
        && typeof item.id === 'string'
        && typeof item.deviceId === 'string'
        && typeof item.createdAt === 'number'
        && isValidHostCommand(item.command),
      )
      .slice(-MAX_QUEUED_COMMANDS);
  } catch {
    return [];
  }
}

/** Validate bounded turn events shared from the active app to dev/remote-host.ts for replay and broadcast. */
export function parseRemoteEvents(raw: string | null): ReconnectEvent[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is ReconnectEvent =>
        isRecord(item)
        && typeof item.turnId === 'string'
        && typeof item.seq === 'number'
        && Number.isInteger(item.seq)
        && item.seq >= 0,
      )
      .slice(-MAX_SYNC_EVENTS);
  } catch {
    return [];
  }
}
