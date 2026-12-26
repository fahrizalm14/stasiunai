// One app at a time may use the data folder: a second one would mark the turns of the first as interrupted.
// The lock is an open SQLite transaction on a separate file, so the system releases it when its owner dies.
import type { Platform } from './contract.js';
import { lockTauriData } from './tauri.js';

/** Also used by `lock_data` in src-tauri/src/lifecycle.rs. Both sides must open the same file the same way. */
export const LOCK_FILE = 'app-lock.db';
export const LOCK_SQL = ".bail on\n.timeout 2000\nBEGIN EXCLUSIVE;\nSELECT 'locked';\n";

const held = new WeakMap<Platform, Promise<boolean>>();

function holdLock(platform: Platform, folder: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const handle = platform.proc.spawn('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', '--', `${folder}/${LOCK_FILE}`]);
    let output = '';
    let errors = '';
    handle.onOutput('stdout', chunk => {
      output += chunk;
      if (output.includes('locked')) resolve(true);
    });
    handle.onOutput('stderr', chunk => { errors += chunk; });
    handle.onError(reject);
    handle.onExit(() => {
      held.delete(platform);
      if (/database is locked/.test(errors)) resolve(false);
      else reject(new Error(errors.trim() || 'Kunci data StasiunAI terlepas.'));
    });
    // Input stays open: closing it would end the transaction.
    handle.write(LOCK_SQL).catch(reject);
  });
}

/** Resolves false when another StasiunAI app uses the folder. Hosts for development and tests do not lock. */
export function lockData(platform: Platform, folder: string): Promise<boolean> {
  if (platform.kind === 'tauri') return lockTauriData();
  if (platform.kind !== 'desktop') return Promise.resolve(true);
  const current = held.get(platform);
  if (current) return current;
  const lock = holdLock(platform, folder);
  held.set(platform, lock);
  lock.then(locked => { if (!locked) held.delete(platform); }, () => held.delete(platform));
  return lock;
}
