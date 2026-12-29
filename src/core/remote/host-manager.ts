// Stage 5: multi-host computer switcher with strict per-host workspace and command isolation.
import type { QuotaSnapshot } from '../quota.js';
import type { HostConnectionStatus, RemoteHostProfile } from './types.js';

/** Sidebar row data. Fields after projectId are optional so older hosts stay readable. */
export interface HostConversationSummary {
  id: string;
  title: string;
  projectId?: string | null;
  updatedAt?: number;
  pinned?: boolean;
  running?: boolean;
  agent?: string;
  status?: { label: string; tone: string };
}

export interface HostProjectSummary {
  id: string;
  name: string;
  path: string;
  defaultAgent?: string | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  permission?: string | null;
  /** Latest commit; only sent for a Git project, which can offer a separate worktree. */
  git?: { label: string };
}

/** Models one agent offers on the host. */
export interface HostModelCatalog {
  models: Array<{ id: string; label: string; efforts: string[] }>;
  defaultModel: string;
}

export interface HostWorkspaceSnapshot {
  projects: HostProjectSummary[];
  conversations: HostConversationSummary[];
  cliStatus: Record<string, { installed: boolean; version?: string | null }>;
  settings: {
    defaultAgent: string;
    defaultCwd: string;
    hostName: string;
    defaultModel?: string;
    defaultEffort?: string;
    /** Missing on hosts with an older app, which cannot change permissions remotely. */
    defaultPermission?: string;
    manageChats?: true;
    fileTransfers?: true;
  };
  /** Per agent, so a phone can offer the same model choices. */
  models?: Record<string, HostModelCatalog>;
  /** Quota last read by the host; missing on hosts with an older app. */
  quota?: QuotaSnapshot;
}

export interface HostCommand {
  id?: string;
  type: 'send_message' | 'stop_turn' | 'approve' | 'deny' | 'update_settings' | 'open_conversation'
    | 'new_chat' | 'set_model' | 'queue_action' | 'set_permission' | 'refresh_quota' | 'retry_message'
    | 'rename_chat' | 'pin_chat' | 'archive_chat' | 'open_artifact' | 'browser_snapshot';
  payload: Record<string, unknown>;
}

export interface HostManagerOptions {
  localHost: Omit<RemoteHostProfile, 'status' | 'isLocal'> & { status?: HostConnectionStatus };
  /** True once the user has enabled or paired Remote on this computer. */
  remoteUsed?: boolean;
  /** Optional host-scoped command executor keyed by hostId. */
  onDispatch?: (hostId: string, command: HostCommand) => Promise<void> | void;
}

function emptyWorkspace(hostName: string): HostWorkspaceSnapshot {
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

function cloneWorkspace(snapshot: HostWorkspaceSnapshot): HostWorkspaceSnapshot {
  return {
    projects: snapshot.projects.map(p => ({ ...p })),
    conversations: snapshot.conversations.map(c => ({ ...c })),
    cliStatus: Object.fromEntries(
      Object.entries(snapshot.cliStatus).map(([k, v]) => [k, { ...v }]),
    ),
    settings: { ...snapshot.settings },
    ...(snapshot.models ? { models: structuredClone(snapshot.models) } : {}),
    ...(snapshot.quota ? { quota: structuredClone(snapshot.quota) } : {}),
  };
}

/**
 * Manages local and paired remote Mac hosts so switching computers strictly isolates
 * projects, conversations, CLI status, settings, and dispatched commands.
 */
export function createRemoteHostManager(options: HostManagerOptions) {
  const localProfile: RemoteHostProfile = {
    ...options.localHost,
    status: 'local',
    isLocal: true,
    activeDevices: options.localHost.activeDevices ?? 0,
  };

  const hosts = new Map<string, RemoteHostProfile>([[localProfile.id, localProfile]]);
  const workspaces = new Map<string, HostWorkspaceSnapshot>([
    [localProfile.id, emptyWorkspace(localProfile.name)],
  ]);
  const listeners = new Set<() => void>();

  let activeHostId = localProfile.id;
  let remoteUsed = Boolean(options.remoteUsed);

  function notify(): void {
    for (const listener of listeners) listener();
  }

  return {
    /** Switcher stays hidden before Remote is enabled or paired with any remote host. */
    isVisible(): boolean {
      return remoteUsed || hosts.size > 1;
    },

    markUsed(used = true): void {
      if (remoteUsed === used) return;
      remoteUsed = used;
      notify();
    },

    getActiveHostId(): string {
      return activeHostId;
    },

    getActiveHost(): RemoteHostProfile {
      const host = hosts.get(activeHostId) ?? localProfile;
      return { ...host };
    },

    listHosts(): RemoteHostProfile[] {
      return Array.from(hosts.values()).map(h => ({ ...h }));
    },

    upsertHost(profile: RemoteHostProfile): void {
      const existing = hosts.get(profile.id);
      hosts.set(profile.id, {
        ...existing,
        ...profile,
        isLocal: profile.id === localProfile.id ? true : Boolean(profile.isLocal),
      });
      if (!workspaces.has(profile.id)) {
        workspaces.set(profile.id, emptyWorkspace(profile.name));
      }
      if (!profile.isLocal) remoteUsed = true;
      notify();
    },

    setHostStatus(hostId: string, status: HostConnectionStatus, lastSeenAt = Date.now()): boolean {
      const host = hosts.get(hostId);
      if (!host) return false;
      host.status = host.isLocal ? 'local' : status;
      host.lastSeenAt = lastSeenAt;
      notify();
      return true;
    },

    setActiveDevices(hostId: string, count: number): boolean {
      const host = hosts.get(hostId);
      if (!host) return false;
      host.activeDevices = Math.max(0, Math.floor(count));
      notify();
      return true;
    },

    removeHost(hostId: string): boolean {
      if (hostId === localProfile.id) return false;
      const removed = hosts.delete(hostId);
      workspaces.delete(hostId);
      if (activeHostId === hostId) activeHostId = localProfile.id;
      if (removed) notify();
      return removed;
    },

    /** Replace the isolated workspace snapshot for one specific host without touching other hosts. */
    setWorkspace(hostId: string, snapshot: HostWorkspaceSnapshot): void {
      if (!hosts.has(hostId)) throw new Error(`Host tidak dikenal: ${hostId}`);
      workspaces.set(hostId, cloneWorkspace(snapshot));
      if (hostId === activeHostId) notify();
    },

    /** Read the isolated workspace snapshot belonging strictly to the requested (or active) host. */
    getWorkspace(hostId = activeHostId): HostWorkspaceSnapshot {
      const host = hosts.get(hostId);
      if (!host) throw new Error(`Host tidak dikenal: ${hostId}`);
      const snap = workspaces.get(hostId) ?? emptyWorkspace(host.name);
      return cloneWorkspace(snap);
    },

    /** Switch active computer and return ONLY that computer's isolated workspace snapshot. */
    switchHost(hostId: string): { host: RemoteHostProfile; workspace: HostWorkspaceSnapshot } {
      const host = hosts.get(hostId);
      if (!host) throw new Error(`Host tidak dikenal: ${hostId}`);
      activeHostId = host.id;
      const workspace = cloneWorkspace(workspaces.get(host.id) ?? emptyWorkspace(host.name));
      notify();
      return { host: { ...host }, workspace };
    },

    /** Dispatch a command strictly to the target host; rejects cross-host mismatches or offline remote hosts. */
    async dispatchToHost(targetHostId: string, command: HostCommand): Promise<{ hostId: string }> {
      if (targetHostId !== activeHostId) {
        throw new Error('Perintah ditolak: host tujuan tidak cocok dengan komputer aktif.');
      }
      const host = hosts.get(targetHostId);
      if (!host) throw new Error(`Host tidak dikenal: ${targetHostId}`);
      if (!host.isLocal && host.status === 'offline') {
        throw new Error(`Komputer "${host.name}" sedang offline.`);
      }
      await options.onDispatch?.(host.id, command);
      return { hostId: host.id };
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
