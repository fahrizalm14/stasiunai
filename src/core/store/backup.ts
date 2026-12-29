// Automatic copies of the database in `backups/auto/`: one a day and one before a migration. Only files named by
// this module are ever pruned, and only after a newer copy passed its check.
import type { Platform } from '../../platform/contract.js';
import { appLog, errorFields } from '../log/logger.js';
import { classifyStorageError, sqliteFileUri, storageError } from './sqlite.js';

export const AUTO_BACKUP_DIR = 'backups/auto';
export const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DAILY_KEPT = 7;
export const PRE_MIGRATION_KEPT = 3;
export const BACKUP_TIMEOUT_MS = 120_000;

const DB_FILE = 'stasiunai.db';
const BACKUP_NAME = /^(?:daily|pre-migration-v(\d+))-(\d{13})\.db$/;
const PARTIAL_NAME = /^(?:daily|pre-migration-v\d+)-\d{13}\.db\.partial(?:-journal|-wal|-shm)?$/;

export interface AutoBackup {
  /** Path inside the data folder. */
  file: string;
  createdAt: number;
  /** Schema version the database had before a migration; undefined for a daily copy. */
  fromVersion?: number;
}

export interface BackupStatus {
  lastAt: number | null;
  count: number;
  bytes: number;
}

const sqlite = (platform: Platform, folder: string, args: string[]) => platform.proc.run('/usr/bin/sqlite3',
  ['-batch', '-init', '/dev/null', ...args], { cwd: folder, timeout: BACKUP_TIMEOUT_MS });

/**
 * Copy the open database to `target`, a path inside the data folder. The final name appears only after a
 * complete copy passed `quick_check`, so a failure leaves an existing target as it was.
 */
export async function copyDatabase(platform: Platform, folder: string, target: string): Promise<void> {
  const partial = `${target}.partial`;
  // An interrupted earlier copy may be unreadable; SQLite treats empty files as a new database and no journal.
  for (const file of [partial, `${partial}-journal`]) await platform.fs.writeText(`${folder}/${file}`, '');
  // `.backup` also copies what is still in the WAL file.
  const copy = await sqlite(platform, folder, ['--', DB_FILE, '.timeout 5000', `.backup ${partial}`]);
  if (copy.code !== 0 || copy.truncated) {
    const error = classifyStorageError(new Error(copy.stderr.trim()));
    if ((error as { code?: string }).code === 'EDBCORRUPT') throw error;
    throw storageError('EBACKUP', 'Database gagal dicadangkan.', error);
  }
  // Read as immutable, or SQLite leaves WAL files next to the copy.
  const check = await sqlite(platform, folder, ['--', `file:${partial}?immutable=1`, 'PRAGMA quick_check(1);']);
  if (check.code !== 0 || check.stdout.trim() !== 'ok') {
    // A faithful copy of a damaged database fails too; say so, because only that case offers recovery.
    const source = await sqlite(platform, folder,
      ['-readonly', '--', sqliteFileUri(`${folder}/${DB_FILE}`), 'PRAGMA quick_check(1);']);
    if (source.code === 0 && source.stdout.trim() !== 'ok') throw storageError('EDBCORRUPT', 'Database is damaged.');
    throw storageError('EBACKUP', 'Salinan database tidak utuh.');
  }
  await platform.fs.rename(`${folder}/${partial}`, `${folder}/${target}`);
}

async function entries(platform: Platform, folder: string): Promise<string[]> {
  const directory = `${folder}/${AUTO_BACKUP_DIR}`;
  if (!await platform.fs.exists(directory)) return [];
  return (await platform.fs.list(directory)).filter(entry => entry.isFile && !entry.isSymbolicLink).map(entry => entry.name);
}

/** Copies made by this module, newest first. */
export async function listAutoBackups(platform: Platform, folder: string): Promise<AutoBackup[]> {
  return (await entries(platform, folder))
    .flatMap(name => {
      const match = BACKUP_NAME.exec(name);
      if (!match) return [];
      const fromVersion = match[1] === undefined ? undefined : Number(match[1]);
      return [{ file: `${AUTO_BACKUP_DIR}/${name}`, createdAt: Number(match[2]), fromVersion }];
    })
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function isAutoBackupFile(file: string): boolean {
  return file.startsWith(`${AUTO_BACKUP_DIR}/`) && BACKUP_NAME.test(file.slice(AUTO_BACKUP_DIR.length + 1));
}

async function remove(platform: Platform, folder: string, files: string[]): Promise<void> {
  if (!files.length) return;
  await platform.proc.run('/bin/rm', ['-f', '--', ...files.map(file => `${folder}/${file}`)], { timeout: 30_000 });
}

/**
 * Daily copies are kept one per local date, pre-migration copies one per schema version: repeated attempts
 * on one day or on one failing migration never push out older history.
 */
export function expiredBackups(backups: AutoBackup[]): AutoBackup[] {
  const days = new Set<string>();
  const versions = new Set<number>();
  return [...backups].sort((a, b) => b.createdAt - a.createdAt).filter(backup => {
    const daily = backup.fromVersion === undefined;
    const group: string | number = daily ? new Date(backup.createdAt).toDateString() : backup.fromVersion!;
    const seen = (daily ? days : versions) as Set<string | number>;
    if (seen.has(group) || seen.size >= (daily ? DAILY_KEPT : PRE_MIGRATION_KEPT)) return true;
    seen.add(group);
    return false;
  });
}

const queues = new Map<string, Promise<unknown>>();

/** One backup at a time per folder, so cleanup never removes the partial file of a running copy. */
function inTurn<T>(folder: string, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(folder) ?? Promise.resolve()).then(task, task);
  queues.set(folder, next.catch(() => {}));
  return next;
}

async function create(platform: Platform, folder: string, fromVersion: number | undefined, now: number): Promise<AutoBackup> {
  const kind = fromVersion === undefined ? 'daily' : `pre-migration-v${fromVersion}`;
  const file = `${AUTO_BACKUP_DIR}/${kind}-${String(now).padStart(13, '0')}.db`;
  const started = Date.now();
  try {
    await platform.fs.mkdirp(`${folder}/${AUTO_BACKUP_DIR}`);
    // Left behind by a copy that was cut off; the lock and the queue mean nothing else is writing them.
    await remove(platform, folder,
      (await entries(platform, folder)).filter(name => PARTIAL_NAME.test(name)).map(name => `${AUTO_BACKUP_DIR}/${name}`));
    try {
      await copyDatabase(platform, folder, file);
    } catch (error) {
      await remove(platform, folder, [`${file}.partial`, `${file}.partial-journal`]).catch(() => {});
      throw error;
    }
  } catch (error) {
    appLog.error('db', 'backup-failed', errorFields(error));
    throw error;
  }
  appLog.info('db', fromVersion === undefined ? 'backup-created' : 'pre-migration-backup-created', {
    durationMs: Date.now() - started,
  });
  // The copy is complete; a failure to delete old ones must not turn it into a failed backup.
  try {
    await remove(platform, folder, expiredBackups(await listAutoBackups(platform, folder)).map(backup => backup.file));
  } catch (error) {
    appLog.warn('db', 'backup-prune-failed', errorFields(error));
  }
  return { file, createdAt: now, fromVersion };
}

export function createBackup(platform: Platform, folder: string, { fromVersion, now = Date.now() }: {
  fromVersion?: number; now?: number;
} = {}): Promise<AutoBackup> {
  return inTurn(folder, () => create(platform, folder, fromVersion, now));
}

/** A new daily copy when the newest one of any kind is older than a day. Resolves null when none is due. */
export function backupIfDue(platform: Platform, folder: string, now = Date.now()): Promise<AutoBackup | null> {
  return inTurn(folder, async () => {
    const [latest] = await listAutoBackups(platform, folder);
    // A clock set far back would otherwise keep the next copy waiting.
    if (latest && Math.abs(now - latest.createdAt) < BACKUP_INTERVAL_MS) return null;
    return create(platform, folder, undefined, now);
  });
}

export async function backupStatus(platform: Platform, folder: string): Promise<BackupStatus> {
  const backups = await listAutoBackups(platform, folder);
  if (!backups.length) return { lastAt: null, count: 0, bytes: 0 };
  const stat = await platform.proc.run('/usr/bin/stat',
    ['-f', '%z', ...backups.map(backup => `${folder}/${backup.file}`)], { timeout: 5_000 });
  const bytes = stat.stdout.split('\n').reduce((sum, line) => sum + (Number(line) || 0), 0);
  return { lastAt: backups[0].createdAt, count: backups.length, bytes };
}
