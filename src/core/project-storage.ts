import type { Platform } from '../platform/contract.js';
import { normalizeAbsolutePath, realPath } from './scoped-files.js';

export function projectStorageRoot(home: string): string {
  const absolute = normalizeAbsolutePath(home);
  if (!absolute || absolute === '/') throw new Error('Folder rumah tidak valid.');
  return `${absolute}/.stasiunai/projects`;
}

export function projectStoragePath(home: string, key: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error('ID penyimpanan proyek tidak valid.');
  return `${projectStorageRoot(home)}/${key}`;
}

/** Validate each component before creating its child. */
export async function ensureProjectStorage(platform: Platform, path: string, workspace = false): Promise<void> {
  const home = normalizeAbsolutePath(await platform.fs.home());
  const root = projectStorageRoot(home);
  const key = path.slice(root.length + 1);
  if (projectStoragePath(home, key) !== path) throw new Error('Lokasi penyimpanan proyek tidak valid.');
  let parent = await realPath(platform, home);
  for (const part of ['.stasiunai', 'projects', key, ...(workspace ? ['workspace'] : [])]) {
    const entry = (await platform.fs.list(parent)).find(item => item.name === part);
    const directory = `${parent}/${part}`;
    if (entry && (!entry.isDirectory || entry.isSymbolicLink)) {
      throw new Error('Penyimpanan proyek harus menggunakan direktori biasa.');
    }
    if (!entry) await platform.fs.mkdirp(directory);
    if (await realPath(platform, directory) !== directory) throw new Error('Lokasi penyimpanan proyek tidak aman.');
    parent = directory;
  }
}
