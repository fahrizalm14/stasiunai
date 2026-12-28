// Dev servers owned by a working folder: every chat in the folder sees the same processes.

import type { Platform, ProcessHandle } from '../../platform/contract.js';
import { parseCommandLine } from '../worktree-setup.js';
import { expoEndpoint, type ExpoEndpoint } from './expo.js';
import { expoProject, type ServerCommand } from './detect.js';
import { createServerLog, findServerUrl } from './output.js';

export type ServerStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface ServerView extends ServerCommand {
  id: string;
  status: ServerStatus;
  url: string;
  expo?: ExpoEndpoint;
}

interface Server extends ServerView {
  handle: ProcessHandle;
  log: ReturnType<typeof createServerLog>;
  exited: Promise<void>;
  /** Marks a server that never prints an address as running. */
  settle?: ReturnType<typeof setTimeout>;
}

interface Group {
  servers: Server[];
  /** The address of this run already opened in the Browser tab. */
  opened: boolean;
  openedExpo?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface DevServerOptions {
  getPlatform: () => Platform | null;
  /** The folder's main address is ready. Called once for each start. */
  onExpoReady?: (folder: string, port: number) => void;
  onReady?: (folder: string, url: string) => void;
  /** A server ended without being asked to, whatever its exit code. */
  onFailed?: (folder: string, server: ServerView) => void;
  /** Time between SIGTERM and SIGKILL. */
  graceMs?: number;
  /** How long a later server waits for the first one before its address opens instead. */
  openDelayMs?: number;
}

const serverId = ({ dir, command }: ServerCommand) => JSON.stringify([dir, command]);
const isAlive = (server: ServerView) => !['stopped', 'failed'].includes(server.status);
const view = ({ id, dir, command, status, url, expo }: Server): ServerView => ({ id, dir, command, status, url, ...(expo ? { expo } : {}) });

export function createDevServers({
  getPlatform, onReady, onExpoReady, onFailed, graceMs = 4000, openDelayMs = 8000,
}: DevServerOptions) {
  const groups = new Map<string, Group>();
  const listeners = new Set<(change: 'state' | 'log') => void>();
  // Starts and stops run one at a time, so a second click cannot create a duplicate process.
  let queue: Promise<unknown> = Promise.resolve();

  const emit = (change: 'state' | 'log') => { for (const listener of [...listeners]) listener(change); };

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  function open(folder: string, group: Group, url: string) {
    if (group.opened) return;
    group.opened = true;
    clearTimeout(group.timer);
    onReady?.(folder, url);
  }

  /** Open the first server's address. Later ones wait, unless everything before them has ended. */
  function considerOpening(folder: string, group: Group) {
    if (group.opened) return;
    const first = group.servers.find(isAlive);
    if (first?.url) { open(folder, group, first.url); return; }
    if (group.timer || !group.servers.some(server => server.url && isAlive(server))) return;
    group.timer = setTimeout(() => {
      group.timer = undefined;
      const ready = group.servers.find(server => server.url && isAlive(server));
      if (ready) open(folder, group, ready.url);
    }, openDelayMs);
  }

  function launch(platform: Platform, folder: string, group: Group, item: ServerCommand, expo?: ExpoEndpoint): Server {
    const args = parseCommandLine(item.command);
    const cwd = item.dir ? `${folder}/${item.dir}` : folder;
    // `env` finds the package manager in PATH without a shell. BROWSER=none keeps the system browser closed.
    const handle = platform.proc.spawn('/usr/bin/env', args, {
      cwd,
      env: { BROWSER: 'none' },
    });
    const log = createServerLog(line => {
      if (!isAlive(server) || server.status === 'stopping') return;
      const endpoint = server.expo && expoEndpoint(line);
      if (endpoint) {
        server.expo = { ...endpoint, web: server.expo?.web };
        server.status = 'running';
        emit('state');
      }
      if (server.url) return;
      const url = findServerUrl(line) || (endpoint ? `http://localhost:${endpoint.port}/` : '');
      if (!url) return;
      if (server.expo && !server.expo.port) {
        const port = Number(new URL(url).port);
        if (port) server.expo = { ...server.expo, port };
      }
      if (server.expo?.port && !group.openedExpo) {
        group.openedExpo = true;
        onExpoReady?.(folder, server.expo.port);
      }
      if (!server.expo || server.expo.web) {
        server.url = url;
        considerOpening(folder, group);
      }
      server.status = 'running';
      emit('state');
    });
    let finish = () => {};
    const server: Server = {
      expo, dir: item.dir, command: item.command, id: serverId(item), status: 'starting', url: '', handle, log,
      exited: new Promise(resolve => { finish = resolve; }),
    };
    for (const stream of ['stdout', 'stderr'] as const) {
      handle.onOutput(stream, chunk => { log.write(stream, chunk); emit('log'); });
    }
    const end = () => {
      if (!isAlive(server)) return;
      clearTimeout(server.settle);
      log.flush();
      const unexpected = server.status !== 'stopping';
      server.status = unexpected ? 'failed' : 'stopped';
      server.url = '';
      finish();
      considerOpening(folder, group);
      emit('log');
      emit('state');
      if (unexpected) onFailed?.(folder, view(server));
    };
    server.settle = setTimeout(() => {
      if (server.status !== 'starting') return;
      server.status = 'running';
      emit('state');
    }, openDelayMs);
    handle.onError(error => { log.write('stderr', `${error.message}\n`); end(); });
    handle.onExit(end);
    return server;
  }

  async function endServer(server: Server) {
    if (!isAlive(server)) return;
    server.status = 'stopping';
    emit('state');
    const endedWithin = (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        server.exited.then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
      ]).finally(() => clearTimeout(timer));
    };
    await server.handle.kill('SIGTERM').catch(() => {});
    if (await endedWithin(graceMs)) return;
    await server.handle.kill('SIGKILL').catch(() => {});
    if (await endedWithin(graceMs)) return;
    // Still alive: keep it listed, so it is never started a second time by accident.
    server.status = 'running';
    emit('state');
    throw new Error(`Server "${server.command}" belum berhenti.`);
  }

  async function startNow(folder: string, commands: readonly ServerCommand[]) {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    const group = groups.get(folder) ?? { servers: [], opened: false };
    const wanted = new Map(commands.map(item => [serverId(item), item]));
    if ([...wanted.keys()].every(id => group.servers.some(server => server.id === id && isAlive(server)))) return;
    // Finish package reads before changing the group or spawning any processes.
    const projects = new Map(await Promise.all([...wanted].map(async ([id, item]) => {
      const cwd = item.dir ? `${folder}/${item.dir}` : folder;
      return [id, await expoProject(platform, cwd, parseCommandLine(item.command))] as const;
    })));
    const kept = group.servers.filter(isAlive);
    groups.set(folder, group);
    group.opened = false;
    group.openedExpo = false;
    group.servers = [];
    try {
      for (const [id, item] of wanted) {
        group.servers.push(kept.find(server => server.id === id) ?? launch(platform, folder, group, item, projects.get(id)));
      }
    } finally {
      // Running processes stay listed even when a later command could not be launched.
      group.servers.push(...kept.filter(server => !group.servers.includes(server)));
      emit('state');
    }
  }

  async function stopNow(folder: string) {
    const group = groups.get(folder);
    if (!group) return;
    clearTimeout(group.timer);
    group.timer = undefined;
    group.opened = true; // A server that ends must not open the address of the next one.
    const results = await Promise.allSettled(group.servers.map(endServer));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  const activeFolders = () => [...groups].filter(([, group]) => group.servers.some(isAlive)).map(([folder]) => folder);

  async function stopFolders(folders: readonly string[]) {
    const results = await Promise.allSettled(folders.map(stopNow));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  return {
    /** Start the commands that are not running yet. Other folders keep running unless `only` is set. */
    start: (folder: string, commands: readonly ServerCommand[], { only = false }: { only?: boolean } = {}) => enqueue(async () => {
      if (only) await stopFolders(activeFolders().filter(item => item !== folder));
      await startNow(folder, commands);
    }),
    /** Stop everything in the folder, wait for it to end, then run the commands. */
    restart: (folder: string, commands: readonly ServerCommand[]) => enqueue(async () => {
      await stopNow(folder);
      await startNow(folder, commands);
    }),
    stop: (folder: string) => enqueue(() => stopNow(folder)),
    stopAll: () => enqueue(() => stopFolders(activeFolders())),
    /** Servers of the last run, including the ones that ended. */
    list: (folder: string): ServerView[] => (groups.get(folder)?.servers ?? []).map(view),
    log: (folder: string, id: string) => groups.get(folder)?.servers.find(server => server.id === id)?.log.text() ?? '',
    isActive: (folder: string) => groups.get(folder)?.servers.some(isAlive) ?? false,
    activeFolders,
    onChange(listener: (change: 'state' | 'log') => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type DevServers = ReturnType<typeof createDevServers>;
