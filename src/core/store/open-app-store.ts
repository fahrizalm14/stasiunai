// Open the store for an installed app: lock the data folder, then keep a copy of the database before the Tauri
// app opens it for the first time.
import type { Platform } from '../../platform/contract.js';
import { lockData } from '../../platform/data-lock.js';
import { openStore } from './repo.js';

export const BACKUP_FILE = 'stasiunai.before-tauri.db';
const BACKUP_TIMEOUT_MS = 120_000;

function storageError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

async function backupOnce(platform: Platform, folder: string): Promise<void> {
  if (!await platform.fs.exists(`${folder}/stasiunai.db`) || await platform.fs.exists(`${folder}/${BACKUP_FILE}`)) return;
  const partial = `${BACKUP_FILE}.partial`;
  // An interrupted earlier copy may be unreadable; SQLite treats empty files as a new database and no journal.
  for (const file of [partial, `${partial}-journal`]) await platform.fs.writeText(`${folder}/${file}`, '');
  // `.backup` also copies what is still in the WAL file. The final name appears only after a complete copy.
  const copy = await platform.proc.run('/usr/bin/sqlite3',
    ['-batch', '-init', '/dev/null', '--', 'stasiunai.db', `.backup ${partial}`], { cwd: folder, timeout: BACKUP_TIMEOUT_MS });
  if (copy.code !== 0) throw storageError('EBACKUP', copy.stderr.trim() || 'Database gagal dicadangkan.');
  // Read as immutable, or SQLite leaves WAL files next to the copy.
  const check = await platform.proc.run('/usr/bin/sqlite3',
    ['-batch', '-init', '/dev/null', '--', `file:${partial}?immutable=1`, 'PRAGMA quick_check(1);'], { cwd: folder, timeout: BACKUP_TIMEOUT_MS });
  if (check.code !== 0 || check.stdout.trim() !== 'ok') throw storageError('EBACKUP', 'Salinan database tidak utuh.');
  await platform.fs.rename(`${folder}/${partial}`, `${folder}/${BACKUP_FILE}`);
}

export async function openAppStore(platform: Platform): ReturnType<typeof openStore> {
  if (platform.kind === 'desktop' || platform.kind === 'tauri') {
    const folder = `${await platform.fs.home()}/.stasiunai`;
    await platform.fs.mkdirp(folder);
    if (!await lockData(platform, folder)) throw storageError('ELOCKED', 'Data sedang dipakai aplikasi lain.');
    if (platform.kind === 'tauri') await backupOnce(platform, folder);
  }
  return openStore(platform);
}
