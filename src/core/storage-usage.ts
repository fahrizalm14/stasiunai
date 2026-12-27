import type { Platform } from '../platform/contract.js';
import { SNAPSHOT_DIR, UPLOADS_DIR, normalizePath } from './artifact-paths.js';
import { batchPaths } from './path-batches.js';
import { BACKUP_FILE } from './store/open-app-store.js';

const DU_TIMEOUT_MS = 120_000;

export type StorageKind = 'database' | 'artifacts' | 'uploads' | 'worktrees' | 'backups';

export interface StorageUsage {
  kind: StorageKind;
  /** Disk usage; null when it could not be measured. */
  bytes: number | null;
}

/** Disk usage of the given paths together. Missing paths count as zero. */
export async function diskUsage(platform: Platform, paths: string[]): Promise<number | null> {
  let total = 0;
  for (const batch of batchPaths(paths)) {
    const found: string[] = [];
    for (const path of batch) if (await platform.fs.exists(path)) found.push(path);
    if (!found.length) continue;
    const result = await platform.proc.run('/usr/bin/du', ['-sk', '--', ...found], { timeout: DU_TIMEOUT_MS });
    const sizes = result.stdout.split('\n').map(line => /^(\d+)\t/.exec(line)?.[1]).filter(Boolean);
    // du still reports what it could read; no output at all means the size is unknown.
    if (!sizes.length) return null;
    total += sizes.reduce((sum, size) => sum + Number(size) * 1024, 0);
  }
  return total;
}

export async function measureStorage(platform: Platform): Promise<StorageUsage[]> {
  const home = normalizePath(await platform.fs.home());
  const data = `${home}/.stasiunai`;
  const backupPaths = await platform.fs.list(data).then(entries => entries
    .filter(entry => !entry.isSymbolicLink && (entry.name === BACKUP_FILE || entry.name === 'backup'
      || entry.name === 'backups' || entry.name.startsWith('backup-') || entry.name.startsWith('recovery-')))
    .map(entry => `${data}/${entry.name}`)).catch(() => null);
  const groups: Array<[StorageKind, string[]]> = [
    ['database', ['stasiunai.db', 'stasiunai.db-wal', 'stasiunai.db-shm'].map(name => `${data}/${name}`)],
    ['artifacts', [`${home}/${SNAPSHOT_DIR}`]],
    ['uploads', [`${home}/${UPLOADS_DIR}`]],
    ['worktrees', [`${data}/worktrees`, `${data}/worktree-snapshots`]],
    ['backups', backupPaths ?? []],
  ];
  const usage: StorageUsage[] = [];
  for (const [kind, paths] of groups) {
    usage.push({ kind, bytes: kind === 'backups' && backupPaths === null ? null : await diskUsage(platform, paths).catch(() => null) });
  }
  return usage;
}
