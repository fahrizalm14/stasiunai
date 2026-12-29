// Open the store for an installed app: lock the data folder, copy the database before it is migrated or before
// the Tauri app opens it for the first time, and restore one of those copies when it is damaged.
import type { Platform } from '../../platform/contract.js';
import { lockData } from '../../platform/data-lock.js';
import {
  BACKUP_TIMEOUT_MS, backupIfDue, copyDatabase, createBackup, isAutoBackupFile, listAutoBackups,
  type AutoBackup,
} from './backup.js';
import { openStore } from './repo.js';
import { checkSchema, migrations } from './migrate.js';
import { classifyStorageError, createSqlite, sqliteFileUri, storageError } from './sqlite.js';

export const BACKUP_FILE = 'stasiunai.before-tauri.db';

const DB_FILE = 'stasiunai.db';
const DB_FILES = [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm'];

export interface RecoveryBackup {
  /** Path inside the data folder. */
  file: string;
  timestamp: number;
  identity: string;
}

export async function dataFolder(platform: Platform): Promise<string> {
  return `${await platform.fs.home()}/.stasiunai`;
}

async function requireLock(platform: Platform, folder: string): Promise<void> {
  if (!await lockData(platform, folder)) throw storageError('ELOCKED', 'Data sedang dipakai aplikasi lain.');
}

function isInstalled(platform: Platform): boolean {
  return platform.kind === 'desktop' || platform.kind === 'tauri';
}

async function backupOnce(platform: Platform, folder: string): Promise<void> {
  if (!await platform.fs.exists(`${folder}/${DB_FILE}`) || await platform.fs.exists(`${folder}/${BACKUP_FILE}`)) return;
  await copyDatabase(platform, folder, BACKUP_FILE);
}

/** The daily copy of an installed app. Callers do not wait for it before showing the app. */
export async function runDailyBackup(platform: Platform): Promise<AutoBackup | null> {
  if (!isInstalled(platform)) return null;
  return backupIfDue(platform, await dataFolder(platform));
}

export async function openAppStore(platform: Platform): ReturnType<typeof openStore> {
  try {
    const folder = await dataFolder(platform);
    const db = createSqlite(platform, `${folder}/${DB_FILE}`);
    await platform.fs.mkdirp(folder);
    if (isInstalled(platform)) await requireLock(platform, folder);
    const existing = await platform.fs.exists(`${folder}/${DB_FILE}`);
    const applied = existing ? await checkSchema(db) : [];
    for (const path of existing ? [folder, `${folder}/${DB_FILE}`] : [folder]) {
      const writable = await platform.proc.run('/bin/test', ['-w', path], { timeout: 5_000 });
      if (writable.code !== 0) throw storageError('EDBACCESS', 'Database or data folder is not writable.');
    }
    if (platform.kind === 'tauri' && existing) await backupOnce(platform, folder);
    // Migrating changes the only copy of the history, so it does not start without a fresh one.
    if (isInstalled(platform) && existing && migrations.some(migration => !applied.includes(migration.version))) {
      await createBackup(platform, folder, { fromVersion: Math.max(0, ...applied) });
    }
    return await openStore(platform, { dir: folder });
  } catch (error) {
    throw classifyStorageError(error);
  }
}

/** The copy as it is now, or null when it is missing, damaged, or made by a newer version. */
async function verifyBackup(platform: Platform, folder: string, file: string): Promise<RecoveryBackup | null> {
  try {
    const path = `${folder}/${file}`;
    const stat = await platform.proc.run('/usr/bin/stat', ['-f', '%m %z %i %c', path], { timeout: 5_000 });
    if (stat.code !== 0 || stat.truncated) return null;
    const identity = stat.stdout.trim();
    const [seconds, size] = identity.split(' ').map(Number);
    if (!Number.isSafeInteger(seconds) || !(size > 0)) return null;
    const check = await platform.proc.run('/usr/bin/sqlite3',
      ['-batch', '-init', '/dev/null', '-readonly', '--', sqliteFileUri(path) + '?immutable=1',
        'PRAGMA trusted_schema=OFF; PRAGMA integrity_check(1);'], { timeout: BACKUP_TIMEOUT_MS });
    if (check.code !== 0 || check.truncated || check.stdout.trim() !== 'ok') return null;
    await checkSchema(createSqlite(platform, path));
    return { file, timestamp: seconds * 1000, identity };
  } catch {
    return null;
  }
}

/** Every usable copy, newest first. The copy from before Tauri comes last, as the last resort. */
export async function findRecoveryBackups(platform: Platform): Promise<RecoveryBackup[]> {
  if (!isInstalled(platform)) return [];
  const folder = await dataFolder(platform);
  const automatic = await listAutoBackups(platform, folder).catch(() => []);
  const found = await Promise.all([
    // The file name keeps the creation time even when the file is moved between disks.
    ...automatic.map(async ({ file, createdAt }) => {
      const backup = await verifyBackup(platform, folder, file);
      return backup && { ...backup, timestamp: createdAt };
    }),
    verifyBackup(platform, folder, BACKUP_FILE),
  ]);
  return found.filter(backup => backup !== null);
}

const recovering = new Set<string>();

function rollbackError(archive: string, cause: unknown) {
  return Object.assign(storageError('EDBROLLBACK', 'Rollback could not return all files.', cause), { archive });
}

/** A null approval leaves the database and its sidecars untouched. */
export async function restoreAppStore(platform: Platform, approved: RecoveryBackup | null): Promise<Awaited<ReturnType<typeof openStore>> | null> {
  if (!approved) return null;
  if (!isInstalled(platform)) throw storageError('EDBRESTORE', 'Recovery requires the installed app.');
  const folder = await dataFolder(platform);
  if (recovering.has(folder)) throw storageError('EDBRESTORE', 'Recovery is already running.');
  recovering.add(folder);
  try {
    await requireLock(platform, folder);
    const backup = approved.file === BACKUP_FILE || isAutoBackupFile(approved.file)
      ? await verifyBackup(platform, folder, approved.file) : null;
    if (!backup || backup.identity !== approved.identity) throw storageError('EDBRESTORE', 'The selected backup changed.');
    const archive = `${folder}/recovery-${crypto.randomUUID()}`;
    const mkdir = await platform.proc.run('/bin/mkdir', ['-m', '700', archive], { timeout: 5_000 });
    if (mkdir.code !== 0) throw storageError('EDBRESTORE', 'Cannot create a recovery folder.');
    // Validate and migrate the replacement before moving any original files.
    const staged = `${archive}/staged`;
    await platform.fs.mkdirp(staged);
    const replacement = `${staged}/${DB_FILE}`;
    const copy = await platform.proc.run('/bin/cp', ['--', `${folder}/${backup.file}`, replacement],
      { timeout: BACKUP_TIMEOUT_MS });
    if (copy.code !== 0 || copy.truncated) throw storageError('EDBRESTORE', 'Cannot copy the backup.');
    await openStore(platform, { dir: staged });
    const [checkpoint] = await createSqlite(platform, replacement).write<{ busy: number }>('PRAGMA wal_checkpoint(TRUNCATE);');
    if (checkpoint?.busy !== 0) throw storageError('EDBRESTORE', 'Cannot checkpoint the restored backup.');

    const moved: string[] = [];
    let published = false;
    try {
      for (const file of DB_FILES) {
        if (!await platform.fs.exists(`${folder}/${file}`)) continue;
        await platform.fs.rename(`${folder}/${file}`, `${archive}/${file}`);
        moved.push(file);
      }
      await platform.fs.rename(replacement, `${folder}/${DB_FILE}`);
      published = true;
      return await openStore(platform, { dir: folder });
    } catch (error) {
      const failures: unknown[] = [];
      if (published) {
        for (const file of DB_FILES) {
          try {
            if (await platform.fs.exists(`${folder}/${file}`)) {
              await platform.fs.rename(`${folder}/${file}`, `${archive}/failed-${file}`);
            }
          } catch (failure) { failures.push(failure); }
        }
        // Leave originals archived if the paths cannot all be cleared safely.
        if (failures.length) throw rollbackError(archive, error);
      }
      for (const file of moved.reverse()) {
        try {
          await platform.fs.rename(`${archive}/${file}`, `${folder}/${file}`);
        } catch (failure) { failures.push(failure); }
      }
      if (failures.length) throw rollbackError(archive, error);
      throw error;
    }
  } finally {
    recovering.delete(folder);
  }
}
