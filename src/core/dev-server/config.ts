// Commands the user confirmed per working folder, stored in `~/.stasiunai/dev-servers.json`.

import type { Platform } from '../../platform/contract.js';
import { decodeFileText, readBoundedFile } from '../scoped-files.js';
import { asList, field, isRecord, str, type Loose } from '../untrusted.js';
import { validateRelPath } from '../workspace-paths.js';
import { parseCommandLine } from '../worktree-setup.js';
import type { ServerCommand } from './detect.js';

const FILE_NAME = 'dev-servers.json';
const MAX_BYTES = 262144;
export const MAX_SERVERS = 12;

/** Validate one command. Throws when it cannot be run safely inside the working folder. */
export function checkServer(dir: string, command: string): ServerCommand {
  const cleanDir = validateRelPath(dir.trim().replace(/^\.\/?/, '').replace(/\/+$/, ''), { allowEmpty: true });
  parseCommandLine(command);
  return { dir: cleanDir, command: command.trim() };
}

function readServers(value: unknown): ServerCommand[] {
  return asList(value).slice(0, MAX_SERVERS).flatMap(item => {
    try { return [checkServer(str(field(item, 'dir')), str(field(item, 'command')))]; } catch { return []; }
  });
}

export function createServerConfig(getPlatform: () => Platform | null) {
  let writes: Promise<unknown> = Promise.resolve();

  function current(): Platform {
    const platform = getPlatform();
    if (!platform) throw new Error('Platform belum siap.');
    return platform;
  }

  async function read(platform: Platform, base: string): Promise<Loose> {
    const path = `${base}/${FILE_NAME}`;
    if (!await platform.fs.exists(path)) return {};
    const file = await readBoundedFile(platform, path, MAX_BYTES);
    if (file.truncated) throw new Error(`File ${FILE_NAME} terlalu besar.`);
    try {
      const folders = field(JSON.parse(decodeFileText(file.base64)), 'folders');
      return isRecord(folders) ? folders : {};
    } catch {
      return {}; // Unreadable choices are asked for again.
    }
  }

  return {
    /** Confirmed commands of a folder, or an empty list when the user has not chosen yet. */
    async load(folder: string): Promise<ServerCommand[]> {
      const platform = current();
      await writes;
      const folders = await read(platform, `${await platform.fs.home()}/.stasiunai`);
      return Object.hasOwn(folders, folder) ? readServers(folders[folder]) : [];
    },

    save(folder: string, servers: readonly ServerCommand[]): Promise<void> {
      const task = writes.then(async () => {
        const platform = current();
        const base = `${await platform.fs.home()}/.stasiunai`;
        await platform.fs.mkdirp(base);
        const folders = new Map(Object.entries(await read(platform, base)));
        folders.set(folder, servers.map(({ dir, command }) => ({ dir, command })));
        const temporary = `${base}/.dev-servers-${crypto.randomUUID()}`;
        await platform.fs.writeText(temporary, JSON.stringify({ version: 1, folders: Object.fromEntries(folders) }, null, 2));
        try {
          await platform.fs.rename(temporary, `${base}/${FILE_NAME}`);
        } catch (error) {
          await platform.fs.trash(temporary).catch(() => {});
          throw error;
        }
      });
      writes = task.catch(() => {});
      return task;
    },
  };
}

export type ServerConfig = ReturnType<typeof createServerConfig>;
