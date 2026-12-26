import { expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { BACKUP_FILE, openAppStore } from '../../src/core/store/open-app-store.js';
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
      await expect(openAppStore(app('tauri', home).platform)).rejects.toMatchObject({ code: 'EBACKUP' });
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
