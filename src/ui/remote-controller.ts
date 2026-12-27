// App-level Remote runtime controller connecting persistent storage, pairing/PIN,
// boot checkpoints, Tailscale checks, multi-host manager, Settings UI, and sidebar switcher.
import type { Platform } from '../platform/contract.js';
import { setTauriKeepAliveOnClose, setTauriLaunchAgent } from '../platform/tauri.js';
import {
  buildLaunchAgentPlist,
  createHostCheckpointStore,
} from '../core/remote/background-service.js';
import { createRemoteHostManager, type HostWorkspaceSnapshot } from '../core/remote/host-manager.js';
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
  onChanged?: () => void;
  onOpenSideChat?: (prompt: string) => void;
  onOpenSettings?: () => void;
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
  let activePlatform: Platform | null = null;
  let hostDir: string | null = null;
  let lastTailscale: TailscaleStatus = unknownTailscaleStatus();
  let interruptedTurns: ActiveTurnCheckpoint[] = [];
  let peerStorage = createMemoryStorage();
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

  async function syncNativeBackground(state: RemoteSettingsState): Promise<void> {
    if (!activePlatform || activePlatform.kind !== 'tauri') return;
    try {
      await setTauriKeepAliveOnClose(state.keepAliveOnClose);
    } catch { /* native command optional during tests or older bundles */ }
    try {
      const home = await activePlatform.fs.home();
      const plistXml = state.launchAtLogin
        ? buildLaunchAgentPlist({
          label: DEFAULT_LAUNCH_AGENT_LABEL,
          executablePath: '/Applications/StasiunAI.app/Contents/MacOS/stasiunai',
          homeDir: home,
          runAtLoad: true,
          keepAlive: state.keepAliveOnClose,
        })
        : null;
      await setTauriLaunchAgent(state.launchAtLogin, DEFAULT_LAUNCH_AGENT_LABEL, plistXml);
    } catch { /* LaunchAgent activation is best-effort on non-packaged dev runs */ }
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
      await setTauriKeepAliveOnClose(state.keepAliveOnClose).catch(() => {});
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
    getPendingPairing: () => pairing.getPendingPairing(),
    onApprovePairing: async (challengeId) => {
      await pairing.approvePairing(challengeId);
      hosts.markUsed(true);
      notify();
    },
    onRejectPairing: async (challengeId) => {
      pairing.rejectPairing(challengeId);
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
    ...(options.onOpenSettings ? { onOpenSettings: options.onOpenSettings } : {}),
  };

  return {
    init,
    settingsHandlers,
    switcherHandlers,
    getState: () => hostSettings.get(),
    getStorageDir: () => hostDir,
    getInterruptedTurns: () => [...interruptedTurns],
    syncLocalWorkspace(snapshot: HostWorkspaceSnapshot): void {
      hosts.setWorkspace(hostSettings.get().hostId, snapshot);
    },
    async addPeerHost(peer: RemoteHostProfile): Promise<void> {
      hosts.upsertHost(peer);
      await persistPeers();
      notify();
    },
    async recordTurnCheckpoint(turn: Omit<ActiveTurnCheckpoint, 'bootId' | 'updatedAt'>): Promise<void> {
      await checkpoints.upsertTurn(turn);
    },
  };
}
