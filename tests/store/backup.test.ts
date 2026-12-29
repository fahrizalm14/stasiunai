import { expect, test } from 'bun:test';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import {
  AUTO_BACKUP_DIR, BACKUP_INTERVAL_MS, backupIfDue, backupStatus, createBackup, listAutoBackups,
} from '../../src/core/store/backup.js';
import {
  BACKUP_FILE, findRecoveryBackups, openAppStore, restoreAppStore, runDailyBackup,
} from '../../src/core/store/open-app-store.js';
import { migrate, migrations } from '../../src/core/store/migrate.js';
import { createSqlite } from '../../src/core/store/sqlite.js';
import type { Platform, ProcessHandle } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';

const DAY = BACKUP_INTERVAL_MS;
const NOON = new Date(2026, 5, 15, 12).getTime();

/** A host with its own home. `failCopies` imitates a full disk; `quit` ends the lock of an installed app. */
function app(home: string, kind: Platform['kind'] = 'desktop') {
  const node = createNodePlatform();
  const started: ProcessHandle[] = [];
  const state = { failCopies: false };
  const platform: Platform = {
    ...node, kind,
    fs: { ...node.fs, home: async () => home },
    proc: {
      ...node.proc,
      spawn: (...args) => {
        const handle = node.proc.spawn(...args);
        started.push(handle);
        return handle;
      },
      run: async (command, args, options) => state.failCopies && args.some(arg => arg.startsWith('.backup'))
        ? { code: 1, signal: null, stdout: '', stderr: 'Error: database or disk is full', truncated: false }
        : node.proc.run(command, args, options),
    },
  };
  const quit = () => Promise.all(started.splice(0).map(handle => new Promise<void>(resolve => {
    handle.onExit(() => resolve());
    void handle.kill('SIGKILL');
  })));
  return { platform, state, quit };
}

async function seed(platform: Platform, folder: string, title: string, list = migrations) {
  await mkdir(folder, { recursive: true });
  const db = createSqlite(platform, `${folder}/stasiunai.db`);
  await migrate(db, list);
  await db.write('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (:id, :title, 1, 1);',
    { id: title, title });
  return db;
}

async function titles(platform: Platform, path: string): Promise<string[]> {
  const rows = await createSqlite(platform, path).query<{ title: string }>('SELECT title FROM conversations ORDER BY title;');
  return rows.map(row => row.title);
}

const autoFiles = (folder: string) => readdir(`${folder}/${AUTO_BACKUP_DIR}`).then(names => names.sort(), () => []);

test('a daily copy is made once a day, not at every start', () => inTemp(async home => {
  const { platform } = app(home);
  const folder = `${home}/.stasiunai`;
  await seed(platform, folder, 'Pertama');
  expect(await backupStatus(platform, folder)).toEqual({ lastAt: null, count: 0, bytes: 0 });
  expect(await backupIfDue(platform, folder, NOON)).not.toBeNull();
  expect(await backupIfDue(platform, folder, NOON + 60_000)).toBeNull();
  expect(await backupIfDue(platform, folder, NOON + DAY - 1)).toBeNull();
  expect(await backupIfDue(platform, folder, NOON + DAY)).not.toBeNull();
  const status = await backupStatus(platform, folder);
  expect(status).toMatchObject({ lastAt: NOON + DAY, count: 2 });
  expect(status.bytes).toBeGreaterThan(0);
}));

test('the copy holds data that is still only in the WAL file', () => inTemp(async home => {
  const { platform, quit } = app(home);
  const folder = `${home}/.stasiunai`;
  const db = await seed(platform, folder, 'Awal');
  await db.query('SELECT 1;');
  // An open connection keeps its commit in the WAL file.
  const writer = platform.proc.spawn('/usr/bin/sqlite3', ['-batch', '-init', '/dev/null', '--', `${folder}/stasiunai.db`]);
  let output = '';
  writer.onOutput('stdout', chunk => { output += chunk; });
  await writer.write("PRAGMA wal_autocheckpoint=0;\nINSERT INTO conversations (id, title, created_at, updated_at) "
    + "VALUES ('w', 'Di WAL', 2, 2);\nSELECT 'written';\n");
  while (!output.includes('written')) await Bun.sleep(10);
  try {
    expect((await stat(`${folder}/stasiunai.db-wal`)).size).toBeGreaterThan(0);
    const backup = await createBackup(platform, folder, { now: NOON });
    expect(await titles(platform, `${folder}/${backup.file}`)).toEqual(['Awal', 'Di WAL']);
  } finally {
    await quit();
  }
}));

test('old copies are removed by date and schema version, and other files stay', () => inTemp(async home => {
  const { platform } = app(home);
  const folder = `${home}/.stasiunai`;
  await seed(platform, folder, 'Data');
  await mkdir(`${folder}/${AUTO_BACKUP_DIR}`, { recursive: true });
  const own = ['catatan.db', 'daily-salinan-saya.db'];
  for (const name of own) await writeFile(`${folder}/${AUTO_BACKUP_DIR}/${name}`, 'mine');
  await writeFile(`${folder}/backups/buatan-sendiri.db`, 'mine');
  for (const fromVersion of [2, 3, 4, 5, 5]) {
    await createBackup(platform, folder, { fromVersion, now: NOON - 30 * DAY + fromVersion * 1000 });
  }
  for (let day = 0; day < 9; day++) await createBackup(platform, folder, { now: NOON + day * DAY });
  // A second copy on the last day replaces that day's copy, not an older day.
  await createBackup(platform, folder, { now: NOON + 8 * DAY + 60_000 });

  const kept = await listAutoBackups(platform, folder);
  expect(kept.filter(item => item.fromVersion === undefined).map(item => item.createdAt))
    .toEqual([NOON + 8 * DAY + 60_000, ...[7, 6, 5, 4, 3, 2].map(day => NOON + day * DAY)]);
  expect(kept.flatMap(item => item.fromVersion ?? [])).toEqual([5, 4, 3]);
  expect(await autoFiles(folder)).toEqual(expect.arrayContaining(own));
  expect(await readFile(`${folder}/backups/buatan-sendiri.db`, 'utf8')).toBe('mine');
}), 30_000);

test('a failed copy keeps the good ones and leaves no partial file', () => inTemp(async home => {
  const host = app(home);
  const folder = `${home}/.stasiunai`;
  await seed(host.platform, folder, 'Baik');
  await createBackup(host.platform, folder, { now: NOON });
  const good = await autoFiles(folder);
  // Left by a copy that was cut off.
  await writeFile(`${folder}/${AUTO_BACKUP_DIR}/daily-${NOON + 1}.db.partial`, 'half');

  host.state.failCopies = true;
  await expect(createBackup(host.platform, folder, { now: NOON + DAY })).rejects.toMatchObject({ code: 'EBACKUP' });
  expect(await autoFiles(folder)).toEqual(good);
  host.state.failCopies = false;

  await writeFile(`${folder}/stasiunai.db`, 'damaged database'.repeat(100));
  await expect(createBackup(host.platform, folder, { now: NOON + 2 * DAY })).rejects.toThrow();
  expect(await autoFiles(folder)).toEqual(good);
}));

test('migration waits for a copy of the old database', () => inTemp(async home => {
  const host = app(home);
  const folder = `${home}/.stasiunai`;
  const path = `${folder}/stasiunai.db`;
  await seed(host.platform, folder, 'Lama', migrations.slice(0, 3));
  const version = async (file: string) => (await createSqlite(host.platform, file)
    .query<{ v: number }>('SELECT max(version) AS v FROM schema_version;'))[0].v;
  try {
    host.state.failCopies = true;
    await expect(openAppStore(host.platform)).rejects.toMatchObject({ code: 'EBACKUP' });
    expect(await version(path)).toBe(3);

    host.state.failCopies = false;
    await openAppStore(host.platform);
    await openAppStore(host.platform);
    expect(await version(path)).toBe(migrations.at(-1)!.version);
    const backups = await listAutoBackups(host.platform, folder);
    expect(backups.map(item => item.fromVersion)).toEqual([3]);
    expect(await version(`${folder}/${backups[0].file}`)).toBe(3);
    // The fresh copy counts, so the daily one is not due yet.
    expect(await runDailyBackup(host.platform)).toBeNull();
  } finally {
    await host.quit();
  }
}));

test('the development bridge makes no automatic copies', () => inTemp(async home => {
  const { platform } = app(home, 'bridge');
  await seed(platform, `${home}/.stasiunai`, 'Dev', migrations.slice(0, 3));
  await openAppStore(platform);
  expect(await runDailyBackup(platform)).toBeNull();
  expect(await autoFiles(`${home}/.stasiunai`)).toEqual([]);
}));

test('recovery offers intact copies newest first and restores the chosen date', () => inTemp(async home => {
  const host = app(home);
  const folder = `${home}/.stasiunai`;
  const path = `${folder}/stasiunai.db`;
  try {
    const db = await seed(host.platform, folder, 'a-lama');
    const oldest = await createBackup(host.platform, folder, { now: NOON });
    await db.write("INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('b', 'b-baru', 2, 2);");
    const middle = await createBackup(host.platform, folder, { now: NOON + DAY });
    const broken = await createBackup(host.platform, folder, { now: NOON + 2 * DAY });
    await writeFile(`${folder}/${broken.file}`, 'damaged copy'.repeat(100));
    await createSqlite(host.platform, `${folder}/${BACKUP_FILE}`).write('CREATE TABLE schema_version (version INTEGER PRIMARY KEY);');
    await writeFile(path, 'damaged database'.repeat(100));

    const offered = await findRecoveryBackups(host.platform);
    expect(offered.map(item => item.file)).toEqual([middle.file, oldest.file, BACKUP_FILE]);
    expect(offered[0].timestamp).toBe(NOON + DAY);
    await expect(restoreAppStore(host.platform, { ...offered[0], file: '../luar.db' }))
      .rejects.toMatchObject({ code: 'EDBRESTORE' });

    await restoreAppStore(host.platform, offered[1]);
    expect(await titles(host.platform, path)).toEqual(['a-lama']);
    // The copies stay where they are.
    expect(await titles(host.platform, `${folder}/${middle.file}`)).toEqual(['a-lama', 'b-baru']);
  } finally {
    await host.quit();
  }
}), 30_000);
