// File-backed RemoteStorageAdapter stored strictly under ~/.stasiunai/remote/.
// Falls back to an in-memory store for demo/fake modes where host filesystem persistence is unused.
import type { Platform } from '../../platform/contract.js';
import type { RemoteStorageAdapter } from './types.js';

export type RemoteStorageKey =
  | 'settings'
  | 'pairing'
  | 'checkpoints'
  | 'hosts'
  | 'workspace'
  | 'pendingPairing'
  | 'commands'
  | 'events';

export interface RemoteStorageSet {
  settings: RemoteStorageAdapter;
  pairing: RemoteStorageAdapter;
  checkpoints: RemoteStorageAdapter;
  hosts: RemoteStorageAdapter;
  workspace: RemoteStorageAdapter;
  pendingPairing: RemoteStorageAdapter;
  commands: RemoteStorageAdapter;
  events: RemoteStorageAdapter;
  dir: string | null;
}

export function createMemoryStorage(): RemoteStorageAdapter {
  let value: string | null = null;
  return {
    async read() { return value; },
    async write(data: string) { value = data; },
  };
}

function fileExistsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT';
}

function createFileStorage(platform: Platform, dir: string, fileName: string): RemoteStorageAdapter {
  const path = `${dir}/${fileName}`;
  let ready: Promise<void> | null = null;

  function ensureDir(): Promise<void> {
    if (!ready) ready = platform.fs.mkdirp(dir).catch(() => {});
    return ready;
  }

  return {
    async read(): Promise<string | null> {
      try {
        const exists = await platform.fs.exists(path);
        if (!exists) return null;
        return await platform.fs.readText(path);
      } catch (error) {
        if (fileExistsError(error)) return null;
        throw error;
      }
    },
    async write(data: string): Promise<void> {
      await ensureDir();
      await platform.fs.writeText(path, data);
    },
  };
}

/** Resolve ~/.stasiunai/remote/ storage adapters for the active platform. */
export async function createRemoteStorageSet(platform: Platform | null): Promise<RemoteStorageSet> {
  const memorySet = (): RemoteStorageSet => ({
    settings: createMemoryStorage(),
    pairing: createMemoryStorage(),
    checkpoints: createMemoryStorage(),
    hosts: createMemoryStorage(),
    workspace: createMemoryStorage(),
    pendingPairing: createMemoryStorage(),
    commands: createMemoryStorage(),
    events: createMemoryStorage(),
    dir: null,
  });
  if (!platform || platform.kind === 'demo' as string || platform.kind === 'fake') {
    return memorySet();
  }
  try {
    const home = (await platform.fs.home()).replace(/\/+$/, '');
    if (!home.startsWith('/')) {
      return memorySet();
    }
    const dir = `${home}/.stasiunai/remote`;
    return {
      settings: createFileStorage(platform, dir, 'settings.json'),
      pairing: createFileStorage(platform, dir, 'pairing.json'),
      checkpoints: createFileStorage(platform, dir, 'checkpoints.json'),
      hosts: createFileStorage(platform, dir, 'hosts.json'),
      workspace: createFileStorage(platform, dir, 'workspace.json'),
      pendingPairing: createFileStorage(platform, dir, 'pending-pairing.json'),
      commands: createFileStorage(platform, dir, 'commands.json'),
      events: createFileStorage(platform, dir, 'events.json'),
      dir,
    };
  } catch {
    return memorySet();
  }
}
