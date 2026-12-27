// Standalone loopback-only (127.0.0.1) Remote host runner for maintainer auth review & local testing.
// Deliberately separate from dev/bridge.ts so the development bridge is NEVER published.
// Usage: bun dev/remote-host.ts [port]
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRemotePairingService } from '../src/core/remote/pairing.js';
import { createRemoteSettingsStore } from '../src/core/remote/settings.js';
import { createRemoteGateway } from '../src/core/remote/server.js';
import type { RemoteStorageAdapter } from '../src/core/remote/types.js';

function fileAdapter(dir: string, fileName: string): RemoteStorageAdapter {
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
      await mkdir(dir, { recursive: true });
      await writeFile(path, data, 'utf8');
    },
  };
}

const remoteDir = join(homedir(), '.stasiunai', 'remote');
const portArg = Number(process.argv[2] ?? '47821');
const port = Number.isInteger(portArg) && portArg > 0 && portArg <= 65535 ? portArg : 47821;

let gateway: ReturnType<typeof createRemoteGateway> | null = null;

const settings = createRemoteSettingsStore(fileAdapter(remoteDir, 'settings.json'), {
  defaultHostName: hostname(),
  onCloseInternetAccess: () => { gateway?.terminateAll('Remote dimatikan di host lokal.'); },
});

const pairing = createRemotePairingService(fileAdapter(remoteDir, 'pairing.json'), {
  onTerminateConnections: (deviceIds) => { gateway?.terminateDevices(deviceIds); },
});

await settings.load();
await pairing.load();

gateway = createRemoteGateway({
  pairing,
  isEnabled: () => settings.get().enabled,
  getHostInfo: () => {
    const s = settings.get();
    return { id: s.hostId, name: s.hostName };
  },
  getWorkspace: () => ({
    projects: [],
    conversations: [],
    cliStatus: {},
    settings: {
      defaultAgent: 'claude',
      defaultCwd: '~',
      hostName: settings.get().hostName,
    },
  }),
});

const running = gateway.startServer(port);
console.log(`StasiunAI Remote host aktif (loopback saja): http://${running.hostname}:${running.port}/remote/health`);
console.log(`Status Remote saat ini: ${settings.get().enabled ? 'aktif' : 'mati (default)'}`);
console.log('Catatan: dev/bridge.ts tetap terpisah dan tidak dipublikasikan.');
