import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { BACKUP_FILE, findRecoveryBackups, openAppStore, restoreAppStore } from '../../src/core/store/open-app-store.js';
import { migrate, migrations } from '../../src/core/store/migrate.js';
import { openStore } from '../../src/core/store/repo.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import type { Platform, ProcessHandle } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createPersistence } from '../../src/ui/persist.js';
import { createStore } from '../../src/ui/state.js';
import { inTemp } from '../temp.js';

/** A host of the given kind with its own home. `quit` ends the processes it started, as closing the app does. */
function app(kind: Platform['kind'], home: string) {
  const node = createNodePlatform();
  const started: ProcessHandle[] = [];
  const platform: Platform = {
    ...node, kind,
    proc: { ...node.proc, spawn: (...args) => {
      const handle = node.proc.spawn(...args);
      started.push(handle);
      return handle;
    } },
    fs: { ...node.fs, home: async () => home },
  };
  return { platform, quit: () => Promise.all(started.splice(0).map(handle => new Promise<void>(resolve => {
    handle.onExit(() => resolve());
    void handle.kill('SIGKILL');
  }))) };
}

async function withTauriLock<T>(locked: boolean, run: () => Promise<T>): Promise<T> {
  const scope = globalThis as { window?: unknown };
  const previous = scope.window;
  scope.window = { __TAURI__: { core: { invoke: async (command: string) => {
    if (command !== 'app_lock_data') throw new Error(command);
    return locked;
  } } } };
  try { return await run(); } finally { scope.window = previous; }
}

test('two installed apps cannot open the same data, and the lock ends with its owner', async () => {
  await inTemp(async home => {
    const first = app('desktop', home);
    const second = app('desktop', home);
    try {
      await openAppStore(first.platform);
      // A retry from the same app keeps the lock it already has.
      await openAppStore(first.platform);
      await expect(openAppStore(second.platform)).rejects.toMatchObject({ code: 'ELOCKED' });
      await first.quit();
      await openAppStore(second.platform);
    } finally {
      await first.quit();
      await second.quit();
    }
  });
}, 20_000);

test('the bridge opens the store without a lock', async () => {
  await inTemp(async home => {
    await openAppStore({ ...app('bridge', home).platform });
    expect(await readdir(`${home}/.stasiunai`).catch(() => [])).not.toContain('app-lock.db');
  });
});

test('the first Tauri start copies an old database before migrating it, and only once', async () => {
  await inTemp(async home => {
    const { platform } = app('tauri', home);
    const folder = `${home}/.stasiunai`;
    await mkdir(folder);
    const old = createSqlite(platform, `${folder}/stasiunai.db`);
    await migrate(old, migrations.slice(0, 3));
    await old.write("INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('c1', 'Lama', 1, 1);");
    await writeFile(`${folder}/${BACKUP_FILE}.partial`, 'interrupted copy');

    await withTauriLock(true, async () => {
      const store = await openAppStore(platform);
      expect((await store.getConversation('c1'))?.title).toBe('Lama');
      await store.updateConversation('c1', { title: 'Baru' });
      await openAppStore(platform);
    });
    const copy = createSqlite(platform, `${folder}/${BACKUP_FILE}`);
    expect(await copy.query('SELECT title FROM conversations;')).toEqual([{ title: 'Lama' }]);
    expect(await copy.query('SELECT max(version) AS version FROM schema_version;')).toEqual([{ version: 3 }]);
    expect(await readdir(folder)).not.toContain(`${BACKUP_FILE}.partial`);
  });
}, 20_000);

test('a new Tauri install has nothing to copy', async () => {
  await inTemp(async home => {
    await withTauriLock(true, () => openAppStore(app('tauri', home).platform));
    expect(await readdir(`${home}/.stasiunai`)).not.toContain(BACKUP_FILE);
  });
});

test('a damaged database is neither opened nor recorded as backed up', async () => {
  await inTemp(async home => {
    await mkdir(`${home}/.stasiunai`);
    await writeFile(`${home}/.stasiunai/stasiunai.db`, 'not a database, but long enough to be read as one'.repeat(20));
    await withTauriLock(true, async () => {
      await expect(openAppStore(app('tauri', home).platform)).rejects.toMatchObject({ code: 'EDBCORRUPT' });
    });
    expect(await readdir(`${home}/.stasiunai`)).not.toContain(BACKUP_FILE);
  });
});

test('the banner names the reason when the data is in use or cannot be copied', async () => {
  for (const [code, text] of [['ELOCKED', 'Aplikasi StasiunAI lain'], ['EBACKUP', 'belum bisa dicadangkan']] as const) {
    const store = createStore();
    const persistence = createPersistence({
      store,
      openStoreImpl: async (): ReturnType<typeof openStore> => { throw Object.assign(new Error(code), { code }); },
    });
    await persistence.init(app('bridge', '/tmp').platform);
    expect(store.state.storageError).toContain(text);
  }
}, 20_000);

test('Tauri rejects a newer schema before changing the database or taking a backup', () => inTemp(async home => {
  const { platform } = app('tauri', home);
  const folder = `${home}/.stasiunai`;
  const path = `${folder}/stasiunai.db`;
  await mkdir(folder);
  await createSqlite(platform, path).transaction('CREATE TABLE schema_version(version INTEGER); INSERT INTO schema_version VALUES (99);');
  const before = await readFile(path);
  const mtime = (await stat(path)).mtimeMs;
  await withTauriLock(true, async () => {
    await expect(openAppStore(platform)).rejects.toMatchObject({ code: 'EDBNEWER' });
  });
  await expect(migrate(createSqlite(platform, path))).rejects.toMatchObject({ code: 'EDBNEWER' });
  expect(await readFile(path)).toEqual(before);
  expect((await stat(path)).mtimeMs).toBe(mtime);
  expect(await readdir(folder)).toEqual(['stasiunai.db']);
}));

test('a newer version committed only in WAL leaves the entire database family unchanged', () => inTemp(async home => {
  const { platform } = app('bridge', home);
  const folder = `${home}/.stasiunai`;
  await mkdir(folder);
  const original = `${home}/live.db`;
  const writer = new Database(original);
  try {
    writer.exec('CREATE TABLE schema_version(version INTEGER); PRAGMA journal_mode=WAL; INSERT INTO schema_version VALUES (99);');
    const path = `${folder}/stasiunai.db`;
    const suffixes = ['', '-wal', '-shm'];
    await Promise.all(suffixes.map(suffix => copyFile(original + suffix, path + suffix)));
    const before = await Promise.all(suffixes.map(suffix => readFile(path + suffix)));
    await expect(openAppStore(platform)).rejects.toMatchObject({ code: 'EDBNEWER' });
    expect(await Promise.all(suffixes.map(suffix => readFile(path + suffix)))).toEqual(before);
    expect((await readdir(folder)).sort()).toEqual(['stasiunai.db', 'stasiunai.db-shm', 'stasiunai.db-wal']);
  } finally {
    writer.close();
  }
}));

test('startup identifies a data folder without write permission', () => inTemp(async home => {
  const { platform } = app('bridge', home);
  const folder = `${home}/.stasiunai`;
  await mkdir(folder);
  await chmod(folder, 0o500);
  try {
    await expect(openAppStore(platform)).rejects.toMatchObject({ code: 'EDBACCESS' });
    const persistence = createPersistence({ store: createStore() });
    await persistence.init(platform);
    expect(persistence.storageIssue().message).toContain(folder);
    expect(persistence.storageIssue().message).toContain('izin');
  } finally {
    await chmod(folder, 0o700);
  }
}));

for (const action of ['restore', 'cancel', 'fail before publish', 'fail after publish'] as const) {
  test(`backup recovery can ${action} while preserving the original database family`, () => inTemp(async home => {
    const first = app('desktop', home);
    const second = app('desktop', home);
    const folder = `${home}/.stasiunai`;
    const path = `${folder}/stasiunai.db`;
    const backupPath = `${folder}/${BACKUP_FILE}`;
    const originals = [['', 'damaged database'.repeat(100)], ['-wal', 'original wal'], ['-shm', 'original shm']] as const;
    try {
      await mkdir(folder);
      const backupDb = createSqlite(first.platform, backupPath);
      await migrate(backupDb, migrations.slice(0, 3));
      await backupDb.write("INSERT INTO conversations(id, title, created_at, updated_at) VALUES ('backup-chat', 'Cadangan', 1, 1);");
      for (const [suffix, contents] of originals) await writeFile(path + suffix, contents);
      // Verify that only an intact backup is offered, and that its original date is used.
      const [backup] = await findRecoveryBackups(first.platform);
      expect(backup?.timestamp).toBe(Math.floor((await stat(backupPath)).mtimeMs / 1000) * 1000);
      if (!backup) throw new Error('Backup missing');
      const backupBytes = await readFile(backupPath);
      const rename = first.platform.fs.rename;
      const mkdirp = first.platform.fs.mkdirp;
      let checkedLock = false;
      first.platform.fs.rename = async (from, to) => {
        if (from === path) {
          await expect(openAppStore(second.platform)).rejects.toMatchObject({ code: 'ELOCKED' });
          checkedLock = true;
        }
        const publishing = to === path && from.includes('/staged/');
        if (action === 'fail before publish' && publishing) throw new Error('Restore interrupted');
        await rename(from, to);
        if (action === 'fail after publish' && publishing) {
          first.platform.fs.mkdirp = async target => {
            if (target === folder) throw new Error('Restore interrupted');
            await mkdirp(target);
          };
        }
      };
      if (action === 'cancel') {
        const before = await readdir(folder);
        await restoreAppStore(first.platform, null);
        expect(await readdir(folder)).toEqual(before);
      } else if (action.startsWith('fail')) {
        await expect(restoreAppStore(first.platform, backup)).rejects.toThrow('Restore interrupted');
      } else {
        await restoreAppStore(first.platform, backup);
      }
      expect(await readFile(backupPath)).toEqual(backupBytes);
      expect(checkedLock).toBe(action !== 'cancel');
      const archive = (await readdir(folder)).find(name => name.startsWith('recovery-'));
      for (const [suffix, contents] of originals) {
        const old = action === 'restore' ? `${folder}/${archive}/stasiunai.db` : path;
        expect(await readFile(old + suffix, 'utf8')).toBe(contents);
      }
      if (action === 'restore') expect((await (await openAppStore(first.platform)).getConversation('backup-chat'))?.title).toBe('Cadangan');
      await rm(backupPath);
      await writeFile(backupPath, 'damaged backup');
      expect(await findRecoveryBackups(first.platform)).toEqual([]);
    } finally {
      await first.quit();
      await second.quit();
    }
  }), 15_000);
}
