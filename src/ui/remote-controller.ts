// App-level Remote runtime controller connecting persistent storage, pairing/PIN,
// boot checkpoints, Tailscale checks, multi-host manager, Settings UI, and sidebar switcher.
import type { Platform } from '../platform/contract.js';
import { getTauriExecutablePath, setTauriKeepAliveOnClose, setTauriLaunchAgent } from '../platform/tauri.js';
import {
  buildLaunchAgentPlist,
  createHostCheckpointStore,
  type ReconnectEvent,
} from '../core/remote/background-service.js';
import { createRemoteClient, normalizeRemoteHostUrl, type RemoteFetchFn } from '../core/remote/client.js';
import { createRemoteHostManager, type HostCommand, type HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
import {
  MAX_SYNC_EVENTS,
  parsePendingPairingHandoff,
  parseQueuedRemoteCommands,
  type PendingPairingHandoff,
} from '../core/remote/handoff.js';
import { createRemotePairingService } from '../core/remote/pairing.js';
import { createRemoteSettingsStore } from '../core/remote/settings.js';
import { createMemoryStorage, createRemoteStorageSet } from '../core/remote/storage.js';
import {
  DEFAULT_TAILSCALE_PATHS,
  parseTailscaleFunnelJson,
  parseTailscaleStatusJson,
  tailscaleFunnelStatusCommand,
  tailscaleStatusCommand,
} from '../core/remote/tailscale.js';
import {
  DEFAULT_LAUNCH_AGENT_LABEL,
  type ActiveTurnCheckpoint,
  type RemoteHostProfile,
  type RemoteSettingsState,
  type TailscaleStatus,
} from '../core/remote/types.js';
import type { RemoteSettingsHandlers } from './settings-remote.js';
import type { RemoteHostSwitcherHandlers } from './remote-host-switcher.js';

export interface RemoteControllerOptions {
  defaultHostName?: string;
  bootId?: string;
  executablePath?: string;
  fetchImpl?: RemoteFetchFn;
  onChanged?: () => void;
  onError?: (message: string) => void;
  onOpenSideChat?: (prompt: string) => void;
  onOpenSettings?: () => void;
  onConnectPeer?: () => void;
  onEditPeer?: (host: RemoteHostProfile) => void;
  onRemovePeer?: (host: RemoteHostProfile) => Promise<void> | void;
  onRefreshPeers?: () => Promise<void> | void;
  onRemoteCommand?: (deviceId: string, command: HostCommand) => Promise<void> | void;
  onHostSwitched?: (host: RemoteHostProfile, workspace: HostWorkspaceSnapshot) => void;
  onInterruptedTurns?: (turns: ActiveTurnCheckpoint[]) => void;
  localPort?: number;
}

function unknownTailscaleStatus(error?: string): TailscaleStatus {
  return {
    installed: false,
    loggedIn: false,
    backendState: 'Unknown',
    dnsName: null,
    funnelEnabled: false,
    funnelUrl: null,
    binaryPath: null,
    ...(error ? { error } : {}),
  };
}

function parsePeerHosts(raw: string | null): RemoteHostProfile[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is RemoteHostProfile =>
      typeof item === 'object'
      && item !== null
      && typeof item.id === 'string'
      && typeof item.name === 'string'
      && (item.status === 'online' || item.status === 'offline' || item.status === 'local'),
    ).map(item => ({
      id: item.id,
      name: item.name,
      status: item.status === 'local' ? 'offline' : item.status,
      ...(typeof item.url === 'string' && item.url.startsWith('https://') ? { url: item.url } : {}),
      ...(typeof item.tailnetHost === 'string' ? { tailnetHost: item.tailnetHost } : {}),
      ...(typeof item.lastSeenAt === 'number' ? { lastSeenAt: item.lastSeenAt } : {}),
      ...(typeof item.activeDevices === 'number' ? { activeDevices: item.activeDevices } : {}),
    }));
  } catch {
    return [];
  }
}

async function probeTailscale(platform: Platform | null): Promise<TailscaleStatus> {
  if (!platform || platform.kind === 'fake' || platform.kind === 'demo' as string) {
    return unknownTailscaleStatus('Pemeriksaan Tailscale tidak tersedia di mode demo.');
  }
  let binaryPath: string | null = null;
  for (const candidate of DEFAULT_TAILSCALE_PATHS) {
    try {
      if (await platform.fs.exists(candidate)) {
        binaryPath = candidate;
        break;
      }
    } catch { /* try next known absolute path */ }
  }
  if (!binaryPath) {
    return unknownTailscaleStatus('Tailscale belum terpasang di lokasi standar macOS.');
  }

  try {
    const statusCmd = tailscaleStatusCommand(binaryPath);
    const statusResult = await platform.proc.run(statusCmd.command, statusCmd.args, { timeout: 6_000 });
    let status = parseTailscaleStatusJson(statusResult.stdout, binaryPath);
    if (status.loggedIn) {
      try {
        const funnelCmd = tailscaleFunnelStatusCommand(binaryPath);
        const funnelResult = await platform.proc.run(funnelCmd.command, funnelCmd.args, { timeout: 6_000 });
        status = parseTailscaleFunnelJson(funnelResult.stdout, status);
      } catch {
        // Funnel status command may fail before Funnel is configured.
      }
    }
    return status;
  } catch {
    return unknownTailscaleStatus('Gagal menjalankan pemeriksaan status Tailscale.');
  }
}

function defaultBootId(): string {
  return `boot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createRemoteController(options: RemoteControllerOptions = {}) {
  const localPort = options.localPort ?? 47821;
  const bootId = options.bootId ?? defaultBootId();
  let executablePath = options.executablePath ?? '/Applications/StasiunAI.app/Contents/MacOS/stasiunai';
  let activePlatform: Platform | null = null;
  let hostDir: string | null = null;
  let lastTailscale: TailscaleStatus = unknownTailscaleStatus();
  let interruptedTurns: ActiveTurnCheckpoint[] = [];
  let peerStorage = createMemoryStorage();
  let workspaceStorage = createMemoryStorage();
  let pendingPairingStorage = createMemoryStorage();
  let commandsStorage = createMemoryStorage();
  let eventsStorage = createMemoryStorage();
  let lastWorkspaceJson = '';
  let lastEventsJson = '';
  let drainingCommands = false;
  let pendingHandoff: PendingPairingHandoff | null = null;
  const trackedRunningTurns = new Map<string, Omit<ActiveTurnCheckpoint, 'bootId' | 'updatedAt'>>();
  let hostSettings = createRemoteSettingsStore(createMemoryStorage(), {
    defaultHostName: options.defaultHostName ?? 'Mac Lokal',
  });
  let pairing = createRemotePairingService(createMemoryStorage());
  let checkpoints = createHostCheckpointStore(createMemoryStorage(), bootId);
  let hosts = createRemoteHostManager({
    localHost: { id: hostSettings.get().hostId, name: hostSettings.get().hostName },
    remoteUsed: false,
  });

  function notify(): void {
    options.onChanged?.();
  }

  async function resolveExecutablePath(): Promise<string> {
    if (options.executablePath) return options.executablePath;
    if (activePlatform?.kind === 'tauri') {
      try {
        const resolved = await getTauriExecutablePath();
        if (resolved && resolved.startsWith('/')) {
          executablePath = resolved;
          return resolved;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Gagal membaca path executable aplikasi.';
        options.onError?.(message);
      }
    }
    return executablePath;
  }

  async function syncNativeBackground(state: RemoteSettingsState): Promise<{ ok: boolean; error?: string }> {
    if (!activePlatform || activePlatform.kind !== 'tauri') return { ok: true };
    const errors: string[] = [];
    try {
      await setTauriKeepAliveOnClose(state.keepAliveOnClose);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'Gagal mengatur mode tetap aktif saat jendela ditutup.');
    }
    try {
      const home = await activePlatform.fs.home();
      const execPath = await resolveExecutablePath();
      const plistXml = state.launchAtLogin
        ? buildLaunchAgentPlist({
          label: DEFAULT_LAUNCH_AGENT_LABEL,
          executablePath: execPath,
          homeDir: home,
          runAtLoad: true,
          keepAlive: state.keepAliveOnClose,
        })
        : null;
      await setTauriLaunchAgent(state.launchAtLogin, DEFAULT_LAUNCH_AGENT_LABEL, plistXml);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : 'Gagal memperbarui LaunchAgent macOS.');
    }
    if (errors.length > 0) {
      const message = errors.join(' ');
      options.onError?.(message);
      return { ok: false, error: message };
    }
    return { ok: true };
  }

  function rebuildHostManager(state: RemoteSettingsState, peers: RemoteHostProfile[]): void {
    hosts = createRemoteHostManager({
      localHost: {
        id: state.hostId,
        name: state.hostName,
        ...(state.funnelUrl ? { url: state.funnelUrl } : {}),
        activeDevices: pairing.activeDeviceCount(),
      },
      remoteUsed: state.used || state.enabled || peers.length > 0 || pairing.listDevices().some(d => !d.revoked),
    });
    for (const peer of peers) hosts.upsertHost(peer);
  }

  async function persistPeers(): Promise<void> {
    const peers = hosts.listHosts().filter(h => !h.isLocal);
    await peerStorage.write(JSON.stringify(peers, null, 2));
  }

  async function init(platform: Platform): Promise<void> {
    activePlatform = platform;
    const storage = await createRemoteStorageSet(platform);
    hostDir = storage.dir;
    peerStorage = storage.hosts;
    workspaceStorage = storage.workspace;
    pendingPairingStorage = storage.pendingPairing;
    commandsStorage = storage.commands;
    eventsStorage = storage.events;
    lastWorkspaceJson = '';
    lastEventsJson = '';
    pendingHandoff = parsePendingPairingHandoff(await pendingPairingStorage.read());

    hostSettings = createRemoteSettingsStore(storage.settings, {
      defaultHostName: options.defaultHostName ?? 'Mac Lokal',
      onCloseInternetAccess: async () => {
        await pairing.disconnectAll();
        notify();
      },
      onInternetReady: () => {
        notify();
      },
    });
    pairing = createRemotePairingService(storage.pairing, {
      onTerminateConnections: () => { notify(); },
    });
    checkpoints = createHostCheckpointStore(storage.checkpoints, bootId);

    const state = await hostSettings.load();
    await pairing.load();
    const recovery = await checkpoints.loadAndRecover();
    interruptedTurns = recovery.interrupted;
    const peers = parsePeerHosts(await peerStorage.read());
    rebuildHostManager(state, peers);

    if (platform.kind === 'tauri') {
      if (state.launchAtLogin) await syncNativeBackground(state);
      else await setTauriKeepAliveOnClose(state.keepAliveOnClose).catch(() => {});
    }
    if (interruptedTurns.length > 0) {
      options.onInterruptedTurns?.([...interruptedTurns]);
    }

    // Restore remote readiness silently after macOS login / restart without requiring a new QR scan.
    if (state.enabled) {
      lastTailscale = await probeTailscale(platform);
      const restored = await hostSettings.restoreWhenReady(lastTailscale);
      if (restored.restored) {
        hosts.upsertHost({
          id: restored.state.hostId,
          name: restored.state.hostName,
          status: 'local',
          isLocal: true,
          ...(restored.state.funnelUrl ? { url: restored.state.funnelUrl } : {}),
          activeDevices: pairing.activeDeviceCount(),
        });
      }
    }
    notify();
  }

  const settingsHandlers: RemoteSettingsHandlers = {
    localPort,
    getState: () => hostSettings.get(),
    getTailscaleStatus: async () => {
      lastTailscale = await probeTailscale(activePlatform);
      return lastTailscale;
    },
    onTestConnection: async () => {
      lastTailscale = await probeTailscale(activePlatform);
      if (!lastTailscale.installed) {
        return { ok: false, message: lastTailscale.error ?? 'Tailscale belum terpasang.' };
      }
      if (!lastTailscale.loggedIn) {
        return { ok: false, message: 'Tailscale terpasang tetapi belum login. Login resmi melalui aplikasi Tailscale.' };
      }
      if (!lastTailscale.funnelEnabled || !lastTailscale.funnelUrl) {
        return { ok: false, message: 'Tailscale siap, tetapi Funnel belum aktif. Tinjau autentikasi HTTP/WS sebelum mengaktifkan Funnel.' };
      }
      return { ok: true, message: `Funnel aktif di ${lastTailscale.funnelUrl}` };
    },
    onSetEnabled: async (enabled) => {
      const result = await hostSettings.setEnabled(enabled);
      hosts.markUsed(result.state.used);
      if (enabled) {
        lastTailscale = await probeTailscale(activePlatform);
        await hostSettings.restoreWhenReady(lastTailscale);
      }
      notify();
      return { state: hostSettings.get(), localAccessPreserved: result.localAccessPreserved };
    },
    onUpdate: async (patch) => {
      const next = await hostSettings.update(patch);
      hosts.upsertHost({
        id: next.hostId,
        name: next.hostName,
        status: 'local',
        isLocal: true,
        ...(next.funnelUrl ? { url: next.funnelUrl } : {}),
        activeDevices: pairing.activeDeviceCount(),
      });
      await syncNativeBackground(next);
      notify();
      return next;
    },
    hasPin: () => pairing.hasPin(),
    onSetPin: async (pin) => {
      await pairing.setHostPin(pin);
      notify();
    },
    onCreatePairingChallenge: async () => {
      const state = hostSettings.get();
      const hostUrl = state.funnelUrl ?? lastTailscale.funnelUrl ?? `http://127.0.0.1:${localPort}`;
      const challenge = pairing.createPairingChallenge({
        hostId: state.hostId,
        hostName: state.hostName,
        hostUrl,
      });
      hosts.markUsed(true);
      notify();
      return {
        id: challenge.id,
        qrPayload: challenge.qrPayload,
        expiresAt: challenge.expiresAt,
        hostUrl: challenge.hostUrl,
      };
    },
    getPendingPairing: () => {
      const localPending = pairing.getPendingPairing();
      if (localPending) return localPending;
      if (pendingHandoff && pendingHandoff.status === 'pending' && Date.now() <= pendingHandoff.expiresAt) {
        return {
          challengeId: pendingHandoff.challengeId,
          deviceName: pendingHandoff.deviceName,
          expiresAt: pendingHandoff.expiresAt,
        };
      }
      return null;
    },
    onApprovePairing: async (challengeId) => {
      if (pendingHandoff && pendingHandoff.challengeId === challengeId && pendingHandoff.status === 'pending') {
        const approved: PendingPairingHandoff = {
          ...pendingHandoff,
          status: 'approve_requested',
          updatedAt: Date.now(),
        };
        pendingHandoff = approved;
        await pendingPairingStorage.write(JSON.stringify(approved, null, 2));
      } else {
        await pairing.approvePairing(challengeId);
      }
      hosts.markUsed(true);
      notify();
    },
    onRejectPairing: async (challengeId) => {
      if (pendingHandoff && pendingHandoff.challengeId === challengeId) {
        const rejected: PendingPairingHandoff = {
          ...pendingHandoff,
          status: 'reject_requested',
          updatedAt: Date.now(),
        };
        pendingHandoff = rejected;
        await pendingPairingStorage.write(JSON.stringify(rejected, null, 2));
      } else {
        pairing.rejectPairing(challengeId);
      }
      notify();
    },
    listDevices: () => pairing.listDevices(),
    onDisconnectDevice: async (deviceId) => {
      await pairing.disconnectDevice(deviceId);
      notify();
    },
    onDisconnectAll: async () => {
      await pairing.disconnectAll();
      notify();
    },
    onRevokeDevice: async (deviceId) => {
      await pairing.revokeDevice(deviceId);
      notify();
    },
    onUnlockDevice: async (deviceId) => {
      await pairing.unlockDevice(deviceId);
      notify();
    },
    ...(options.onOpenSideChat ? { onOpenSideChat: options.onOpenSideChat } : {}),
  };

  const switcherHandlers: RemoteHostSwitcherHandlers = {
    isVisible: () => hosts.isVisible() || pairing.listDevices().some(d => !d.revoked),
    listHosts: () => hosts.listHosts(),
    getActiveHostId: () => hosts.getActiveHostId(),
    onSelectHost: (hostId) => {
      const result = hosts.switchHost(hostId);
      options.onHostSwitched?.(result.host, result.workspace);
      notify();
    },
    listDevices: () => pairing.listDevices(),
    activeDeviceCount: () => pairing.activeDeviceCount(),
    onDisconnectDevice: async (deviceId) => {
      await pairing.disconnectDevice(deviceId);
      notify();
    },
    onDisconnectAll: async () => {
      await pairing.disconnectAll();
      notify();
    },
    onRevokeDevice: async (deviceId) => {
      await pairing.revokeDevice(deviceId);
      notify();
    },
    onUnlockDevice: async (deviceId) => {
      await pairing.unlockDevice(deviceId);
      notify();
    },
    ...(options.onConnectPeer ? { onConnectPeer: options.onConnectPeer } : {}),
    ...(options.onOpenSettings ? { onOpenRemoteSettings: options.onOpenSettings } : {}),
    ...(options.onEditPeer ? { onEditPeer: options.onEditPeer } : {}),
    onRemovePeer: async (host) => {
      if (options.onRemovePeer) {
        await options.onRemovePeer(host);
        return;
      }
      await removePeerHost(host.id);
    },
    onRefreshPeers: async () => {
      if (options.onRefreshPeers) {
        await options.onRefreshPeers();
        return;
      }
      await refreshAllPeerStatuses();
    },
  };

  async function removePeerHost(hostId: string): Promise<boolean> {
    const wasActive = hosts.getActiveHostId() === hostId;
    const removed = hosts.removeHost(hostId);
    if (!removed) return false;
    await persistPeers();
    if (wasActive) {
      const localId = hostSettings.get().hostId;
      const switched = hosts.switchHost(localId);
      options.onHostSwitched?.(switched.host, switched.workspace);
    }
    notify();
    return true;
  }

  async function updatePeerHost(hostId: string, patch: { name?: string; url?: string }): Promise<RemoteHostProfile | null> {
    const existing = hosts.listHosts().find(h => h.id === hostId && !h.isLocal);
    if (!existing) return null;
    const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 80) : existing.name;
    if (!nextName) throw new Error('Nama komputer tidak boleh kosong.');
    const nextUrl = patch.url !== undefined ? normalizeRemoteHostUrl(patch.url) : existing.url;
    const updated: RemoteHostProfile = {
      ...existing,
      name: nextName,
      ...(nextUrl ? { url: nextUrl } : {}),
    };
    hosts.upsertHost(updated);
    await persistPeers();
    notify();
    return updated;
  }

  function setPeerHostStatus(hostId: string, status: 'online' | 'offline'): boolean {
    const changed = hosts.setHostStatus(hostId, status);
    if (changed) notify();
    return changed;
  }

  async function checkPeerHealth(hostId: string, fetchImpl?: RemoteFetchFn): Promise<{ ok: boolean; status: 'online' | 'offline' }> {
    const peer = hosts.listHosts().find(h => h.id === hostId && !h.isLocal);
    if (!peer?.url) {
      setPeerHostStatus(hostId, 'offline');
      return { ok: false, status: 'offline' };
    }
    try {
      const client = createRemoteClient({
        hostUrl: peer.url,
        ...(fetchImpl ?? options.fetchImpl ? { fetchImpl: fetchImpl ?? options.fetchImpl } : {}),
      });
      const res = await client.checkHealth();
      const status: 'online' | 'offline' = res.ok ? 'online' : 'offline';
      setPeerHostStatus(hostId, status);
      return { ok: res.ok, status };
    } catch {
      setPeerHostStatus(hostId, 'offline');
      return { ok: false, status: 'offline' };
    }
  }

  async function refreshAllPeerStatuses(fetchImpl?: RemoteFetchFn): Promise<void> {
    const peers = hosts.listHosts().filter(h => !h.isLocal);
    await Promise.all(peers.map(peer => checkPeerHealth(peer.id, fetchImpl)));
  }

  async function persistWorkspaceSnapshot(snapshot: HostWorkspaceSnapshot): Promise<void> {
    const state = hostSettings.get();
    if (!state.enabled && !state.used) return;
    const json = JSON.stringify(snapshot);
    if (json === lastWorkspaceJson) return;
    lastWorkspaceJson = json;
    await workspaceStorage.write(json).catch(() => {});
  }

  return {
    init,
    settingsHandlers,
    switcherHandlers,
    getState: () => hostSettings.get(),
    getStorageDir: () => hostDir,
    getInterruptedTurns: () => [...interruptedTurns],
    hasPeerHosts: () => hosts.listHosts().some(h => !h.isLocal),
    listPeerHosts: () => hosts.listHosts().filter(h => !h.isLocal),
    isLocalHostActive: () => hosts.getActiveHostId() === hostSettings.get().hostId,
    getActiveHost: () => hosts.getActiveHost(),
    getActiveHostWorkspace: () => hosts.getWorkspace(hosts.getActiveHostId()),
    switchToLocalHost(): void {
      const switched = hosts.switchHost(hostSettings.get().hostId);
      options.onHostSwitched?.(switched.host, switched.workspace);
      notify();
    },
    async refreshPendingPairing(): Promise<PendingPairingHandoff | null> {
      pendingHandoff = parsePendingPairingHandoff(await pendingPairingStorage.read());
      notify();
      return pendingHandoff;
    },
    async drainRemoteCommands(): Promise<number> {
      if (drainingCommands) return 0;
      drainingCommands = true;
      try {
        const queued = parseQueuedRemoteCommands(await commandsStorage.read().catch(() => null));
        if (queued.length === 0) return 0;
        await commandsStorage.write('[]').catch(() => {});
        let processed = 0;
        for (const entry of queued) {
          try {
            await options.onRemoteCommand?.(entry.deviceId, entry.command);
            processed += 1;
          } catch (error) {
            const msg = error instanceof Error ? error.message : 'Gagal menjalankan perintah remote.';
            options.onError?.(msg);
          }
        }
        return processed;
      } finally {
        drainingCommands = false;
      }
    },
    async publishRemoteEvents(events: ReconnectEvent[]): Promise<void> {
      const state = hostSettings.get();
      if (!state.enabled && !state.used) return;
      const bounded = events.slice(-MAX_SYNC_EVENTS);
      const json = JSON.stringify(bounded);
      if (json === lastEventsJson) return;
      lastEventsJson = json;
      await eventsStorage.write(json).catch(() => {});
    },
    syncLocalWorkspace(snapshot: HostWorkspaceSnapshot): void {
      hosts.setWorkspace(hostSettings.get().hostId, snapshot);
      void persistWorkspaceSnapshot(snapshot);
    },
    async addPeerHost(peer: RemoteHostProfile, workspace?: HostWorkspaceSnapshot): Promise<void> {
      hosts.upsertHost(peer);
      if (workspace) hosts.setWorkspace(peer.id, workspace);
      await persistPeers();
      notify();
    },
    setPeerWorkspace(hostId: string, workspace: HostWorkspaceSnapshot): void {
      hosts.setWorkspace(hostId, workspace);
      notify();
    },
    updatePeerHost,
    removePeerHost,
    setPeerHostStatus,
    checkPeerHealth,
    refreshAllPeerStatuses,
    async recordTurnCheckpoint(turn: Omit<ActiveTurnCheckpoint, 'bootId' | 'updatedAt'>): Promise<void> {
      await checkpoints.upsertTurn(turn);
    },
    async syncRunningTurns(turns: Array<Omit<ActiveTurnCheckpoint, 'bootId' | 'updatedAt'>>): Promise<void> {
      const nextIds = new Set(turns.map(t => t.turnId));
      for (const [turnId, prev] of [...trackedRunningTurns.entries()]) {
        if (!nextIds.has(turnId)) {
          trackedRunningTurns.delete(turnId);
          await checkpoints.upsertTurn({ ...prev, status: 'done' });
        }
      }
      for (const turn of turns) {
        trackedRunningTurns.set(turn.turnId, turn);
        await checkpoints.upsertTurn(turn);
      }
    },
  };
}
