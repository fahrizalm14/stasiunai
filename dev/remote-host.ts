// Standalone loopback-only (127.0.0.1) Remote host runner for maintainer auth review & local testing.
// Deliberately separate from dev/bridge.ts so the development bridge is NEVER published.
// Usage: bun dev/remote-host.ts [port]
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { readFile, writeFile, mkdir, unlink, rename } from 'node:fs/promises';
import type { ReconnectEvent } from '../src/core/remote/background-service.js';
import { randomToken } from '../src/core/remote/crypto.js';
import {
  MAX_QUEUED_COMMANDS,
  parsePendingPairingHandoff,
  parseQueuedRemoteCommands,
  parseRemoteEvents,
  parseWorkspaceSnapshot,
  type PendingPairingHandoff,
  type QueuedRemoteCommand,
} from '../src/core/remote/handoff.js';
import type { HostCommand, HostWorkspaceSnapshot } from '../src/core/remote/host-manager.js';
import { createRemotePairingService } from '../src/core/remote/pairing.js';
import { createRemoteSettingsStore } from '../src/core/remote/settings.js';
import { createRemoteGateway } from '../src/core/remote/server.js';
import type { RemoteStorageAdapter } from '../src/core/remote/types.js';

async function writeAtomic(dir: string, fileName: string, data: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const target = join(dir, fileName);
  const tmp = `${target}.${process.pid}.${randomToken(4)}.tmp`;
  await writeFile(tmp, data, 'utf8');
  await rename(tmp, target);
}

function fileAdapter(dir: string, fileName: string, onWritten?: (raw: string) => void): RemoteStorageAdapter {
  const path = join(dir, fileName);
  return {
    async read() {
      try {
        return await readFile(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw error;
      }
    },
    async write(data: string) {
      await writeAtomic(dir, fileName, data);
      onWritten?.(data);
    },
  };
}

const remoteDir = join(homedir(), '.stasiunai', 'remote');
const pendingPairingPath = join(remoteDir, 'pending-pairing.json');
const portArg = Number(process.argv[2] ?? '47821');
const port = Number.isInteger(portArg) && portArg > 0 && portArg <= 65535 ? portArg : 47821;
const syncIntervalMs = 500;

let gateway: ReturnType<typeof createRemoteGateway> | null = null;
const pendingPairingTokens = new Map<string, string>();
let lastSettingsRaw: string | null = null;
let lastPairingRaw: string | null = null;
let lastWorkspaceRaw: string | null = null;
let lastEventsRaw: string | null = null;
let eventsInitialized = false;
const broadcastSeen = new Set<string>();
let cachedWorkspace: HostWorkspaceSnapshot | null = null;
let cachedEvents: ReconnectEvent[] = [];
let syncing = false;
let commandQueueLock: Promise<void> = Promise.resolve();

const settingsStorage = fileAdapter(remoteDir, 'settings.json', (raw) => { lastSettingsRaw = raw; });
const pairingStorage = fileAdapter(remoteDir, 'pairing.json', (raw) => { lastPairingRaw = raw; });
const workspaceStorage = fileAdapter(remoteDir, 'workspace.json');
const pendingStorage = fileAdapter(remoteDir, 'pending-pairing.json');
const commandsStorage = fileAdapter(remoteDir, 'commands.json');
const eventsStorage = fileAdapter(remoteDir, 'events.json');

async function reloadSettingsIfChanged(): Promise<void> {
  const raw = await settingsStorage.read().catch(() => null);
  if (raw === lastSettingsRaw) return;
  lastSettingsRaw = raw;
  const wasEnabled = settings.get().enabled;
  const next = await settings.load();
  if (wasEnabled && !next.enabled) {
    gateway?.terminateAll('Remote dimatikan di host lokal.');
  }
}

async function reloadPairingIfChanged(): Promise<void> {
  const raw = await pairingStorage.read().catch(() => null);
  if (raw === lastPairingRaw) return;
  lastPairingRaw = raw;
  await pairing.load();
  // Immediately terminate sockets for devices revoked, locked, or disconnected by the UI app.
  gateway?.pruneUnauthorizedSockets('Akses perangkat telah berubah di host lokal.');
}

async function refreshWorkspace(): Promise<HostWorkspaceSnapshot> {
  const raw = await workspaceStorage.read().catch(() => null);
  if (raw !== lastWorkspaceRaw || !cachedWorkspace) {
    lastWorkspaceRaw = raw;
    cachedWorkspace = parseWorkspaceSnapshot(raw, settings.get().hostName);
  }
  return cachedWorkspace;
}

async function refreshEventsAndBroadcast(): Promise<void> {
  const raw = await eventsStorage.read().catch(() => null);
  if (eventsInitialized && raw === lastEventsRaw) return;
  const firstLoad = !eventsInitialized;
  eventsInitialized = true;
  lastEventsRaw = raw;
  const events = parseRemoteEvents(raw);
  cachedEvents = events;
  for (const event of events) {
    const key = `${event.turnId}:${event.seq}`;
    if (broadcastSeen.has(key)) continue;
    broadcastSeen.add(key);
    if (!firstLoad) gateway?.broadcast(event);
  }
  if (broadcastSeen.size > 1000) {
    const entries = [...broadcastSeen].slice(-500);
    broadcastSeen.clear();
    for (const key of entries) broadcastSeen.add(key);
  }
}

async function enqueueCommand(deviceId: string, command: HostCommand): Promise<void> {
  const next = commandQueueLock.then(async () => {
    const existing = parseQueuedRemoteCommands(await commandsStorage.read().catch(() => null));
    const entry: QueuedRemoteCommand = {
      id: randomToken(8),
      deviceId,
      command,
      createdAt: Date.now(),
    };
    const merged = [...existing, entry].slice(-MAX_QUEUED_COMMANDS);
    await commandsStorage.write(JSON.stringify(merged, null, 2));
  });
  commandQueueLock = next.catch(() => {});
  await next;
}

async function clearPendingFile(): Promise<void> {
  try {
    await unlink(pendingPairingPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      // Non-fatal: overwrite only when needed.
    }
  }
}

async function reconcilePendingApproval(): Promise<void> {
  const handoff = parsePendingPairingHandoff(await pendingStorage.read().catch(() => null));
  if (!handoff) return;
  if (handoff.status === 'reject_requested') {
    pairing.rejectPairing(handoff.challengeId);
    pendingPairingTokens.delete(handoff.challengeId);
    await clearPendingFile();
    return;
  }
  if (handoff.status === 'approve_requested') {
    const pairingToken = pendingPairingTokens.get(handoff.challengeId);
    if (!pairingToken) {
      await clearPendingFile();
      return;
    }
    try {
      await reloadPairingIfChanged();
      const approved = await pairing.approvePairing(handoff.challengeId, handoff.deviceName);
      // Keep the one-time deviceToken strictly in memory — never persist it to pending-pairing.json.
      gateway?.publishApprovedPairing(handoff.challengeId, pairingToken, approved.device.id, approved.deviceToken);
    } finally {
      pendingPairingTokens.delete(handoff.challengeId);
      await clearPendingFile();
    }
  }
}

const settings = createRemoteSettingsStore(settingsStorage, {
  defaultHostName: hostname(),
  onCloseInternetAccess: () => { gateway?.terminateAll('Remote dimatikan di host lokal.'); },
});

const pairing = createRemotePairingService(pairingStorage, {
  onTerminateConnections: (deviceIds) => { gateway?.terminateDevices(deviceIds); },
});

lastSettingsRaw = await settingsStorage.read().catch(() => null);
lastPairingRaw = await pairingStorage.read().catch(() => null);
await settings.load();
await pairing.load();
await refreshWorkspace();
await refreshEventsAndBroadcast();

gateway = createRemoteGateway({
  pairing,
  isEnabled: () => settings.get().enabled,
  getHostInfo: () => {
    const s = settings.get();
    return { id: s.hostId, name: s.hostName };
  },
  getWorkspace: () => cachedWorkspace ?? parseWorkspaceSnapshot(null, settings.get().hostName),
  getEventsSince: (turnId, fromSeq) => cachedEvents.filter(event => event.turnId === turnId && event.seq >= fromSeq),
  onCommand: async (deviceId, command) => {
    await enqueueCommand(deviceId, command);
  },
  onPairingRequested: (info) => {
    const pending = pairing.getPendingPairing();
    if (!pending) return;
    pendingPairingTokens.set(info.challengeId, info.pairingToken);
    const handoff: PendingPairingHandoff = {
      challengeId: pending.challengeId,
      deviceName: pending.deviceName,
      expiresAt: pending.expiresAt,
      status: 'pending',
      updatedAt: Date.now(),
    };
    void pendingStorage.write(JSON.stringify(handoff, null, 2)).catch(() => {});
  },
});

async function tickSync(): Promise<void> {
  if (syncing) return;
  syncing = true;
  try {
    await reloadSettingsIfChanged();
    await reloadPairingIfChanged();
    await refreshWorkspace();
    await refreshEventsAndBroadcast();
    await reconcilePendingApproval();
  } finally {
    syncing = false;
  }
}

// Sync settings, pairing, workspace, events, and local approval handoff without opening SQLite.
const syncTimer = setInterval(() => {
  void tickSync();
}, syncIntervalMs);

const running = gateway.startServer(port);
process.on('SIGINT', () => {
  clearInterval(syncTimer);
  running.stop();
  process.exit(0);
});
process.on('SIGTERM', () => {
  clearInterval(syncTimer);
  running.stop();
  process.exit(0);
});
console.log(`StasiunAI Remote host aktif (loopback saja): http://${running.hostname}:${running.port}/remote/health`);
console.log(`Status Remote saat ini: ${settings.get().enabled ? 'aktif' : 'mati (default)'}`);
console.log('Catatan: dev/bridge.ts tetap terpisah dan tidak dipublikasikan.');
