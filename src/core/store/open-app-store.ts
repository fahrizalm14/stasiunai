// Open the store for an installed app: lock the data folder, then keep a copy of the database before the Tauri
// app opens it for the first time.
import type { Platform } from '../../platform/contract.js';
import { lockData } from '../../platform/data-lock.js';
import { openStore } from './repo.js';
import { checkSchema } from './migrate.js';
import { classifyStorageError, createSqlite, sqliteFileUri, storageError } from './sqlite.js';

export const BACKUP_FILE = 'stasiunai.before-tauri.db';
const BACKUP_TIMEOUT_MS = 120_000;

const DB_FILE = 'stasiunai.db';
const DB_FILES = [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm'];

export interface RecoveryBackup {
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
  if (!await platform.fs.exists(`${folder}/stasiunai.db`) || await platform.fs.exists(`${folder}/${BACKUP_FILE}`)) return;
  const partial = `${BACKUP_FILE}.partial`;
  // An interrupted earlier copy may be unreadable; SQLite treats empty files as a new database and no journal.
  for (const file of [partial, `${partial}-journal`]) await platform.fs.writeText(`${folder}/${file}`, '');
  // `.backup` also copies what is still in the WAL file. The final name appears only after a complete copy.
  const copy = await platform.proc.run('/usr/bin/sqlite3',
    ['-batch', '-init', '/dev/null', '--', 'stasiunai.db', `.backup ${partial}`], { cwd: folder, timeout: BACKUP_TIMEOUT_MS });
  if (copy.code !== 0 || copy.truncated) {
    const error = classifyStorageError(new Error(copy.stderr.trim()));
    if ((error as { code?: string }).code === 'EDBCORRUPT') throw error;
    throw storageError('EBACKUP', 'Database gagal dicadangkan.', error);
  }
  // Read as immutable, or SQLite leaves WAL files next to the copy.
  const check = await platform.proc.run('/usr/bin/sqlite3',
    ['-batch', '-init', '/dev/null', '--', `file:${partial}?immutable=1`, 'PRAGMA quick_check(1);'], { cwd: folder, timeout: BACKUP_TIMEOUT_MS });
  if (check.code !== 0 || check.stdout.trim() !== 'ok') throw storageError('EBACKUP', 'Salinan database tidak utuh.');
  await platform.fs.rename(`${folder}/${partial}`, `${folder}/${BACKUP_FILE}`);
}

export async function openAppStore(platform: Platform): ReturnType<typeof openStore> {
  try {
    const folder = await dataFolder(platform);
    const db = createSqlite(platform, `${folder}/${DB_FILE}`);
    await platform.fs.mkdirp(folder);
    if (isInstalled(platform)) await requireLock(platform, folder);
    const existing = await platform.fs.exists(`${folder}/${DB_FILE}`);
    if (existing) await checkSchema(db);
    for (const path of existing ? [folder, `${folder}/${DB_FILE}`] : [folder]) {
      const writable = await platform.proc.run('/bin/test', ['-w', path], { timeout: 5_000 });
      if (writable.code !== 0) throw storageError('EDBACCESS', 'Database or data folder is not writable.');
    }
    if (platform.kind === 'tauri' && existing) await backupOnce(platform, folder);
    return await openStore(platform, { dir: folder });
  } catch (error) {
    throw classifyStorageError(error);
  }
}

export async function findRecoveryBackup(platform: Platform): Promise<RecoveryBackup | null> {
  if (!isInstalled(platform)) return null;
  try {
    const path = `${await dataFolder(platform)}/${BACKUP_FILE}`;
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
    return { timestamp: seconds * 1000, identity };
  } catch {
    return null;
  }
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
    const backup = await findRecoveryBackup(platform);
    if (!backup || backup.identity !== approved.identity) throw storageError('EDBRESTORE', 'The selected backup changed.');
    const archive = `${folder}/recovery-${crypto.randomUUID()}`;
    const mkdir = await platform.proc.run('/bin/mkdir', ['-m', '700', archive], { timeout: 5_000 });
    if (mkdir.code !== 0) throw storageError('EDBRESTORE', 'Cannot create a recovery folder.');
    // Validate and migrate the replacement before moving any original files.
    const staged = `${archive}/staged`;
    await platform.fs.mkdirp(staged);
    const replacement = `${staged}/${DB_FILE}`;
    const copy = await platform.proc.run('/bin/cp', ['--', `${folder}/${BACKUP_FILE}`, replacement],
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
