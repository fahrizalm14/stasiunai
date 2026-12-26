import { expect, test } from 'bun:test';
import { symlink } from 'node:fs/promises';
import { relative } from 'node:path';
import { createSqlite, REALPATH_TIMEOUT_MS, SQLITE_TIMEOUT_MS } from '../../src/core/store/sqlite.js';
import type { RunOptions } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from './fixture.js';

const platform = createNodePlatform();

test('binds strings, numbers and null through sqlite3 dot commands', () => withStoreDir(async dir => {
  const db = createSqlite(platform, `${dir}/data with spaces.db`);
  await db.write('CREATE TABLE sample (id INTEGER PRIMARY KEY, value);');
  const values = [
    '', '001', 'NULL', 'true', '0x41', "'double\";single'", "'); drop table sample; --",
    "baris satu\r\n.parameter clear\nbaris tiga\\n\t'\"", 'Café 你好 العربية 👩🏽‍💻',
    'teks panjang \u0000 😺;\n\''.repeat(20_000), -42, 2.75, 1e-7, null,
  ];
  for (const [id, value] of values.entries()) {
    await db.write('INSERT INTO sample (id, value) VALUES (:id, :value);', { id, value });
  }
  const rows = await db.query<{ value: string; type: string }>(
    'SELECT json_quote(value) AS value, typeof(value) AS type FROM sample ORDER BY id;',
  );
  expect(rows.map(row => JSON.parse(row.value))).toEqual(values);
  expect(rows.map(row => row.type)).toEqual([
    ...Array(10).fill('text'), 'integer', 'real', 'real', 'null',
  ]);
  await expect(db.query('SELECT :value;', { 'value\n': 'invalid parameter name' })).rejects.toThrow(TypeError);
  await expect(db.query('SELECT :value;', { value: Infinity })).rejects.toThrow(TypeError);
}));

test('rolls back after a failed statement and allows the next write', () => withStoreDir(async dir => {
  const db = createSqlite(platform, `${dir}/rollback.db`);
  await db.write('CREATE TABLE sample (value TEXT PRIMARY KEY NOT NULL);');
  await expect(db.transaction(`
    INSERT INTO sample VALUES (:first);
    INSERT INTO sample VALUES (:first);
    INSERT INTO sample VALUES (:last);`, { first: 'first', last: 'last' })).rejects.toThrow('UNIQUE constraint failed');
  expect(await db.query('SELECT value FROM sample;')).toEqual([]);
  await db.transaction(`
    INSERT INTO sample VALUES (:first);
    INSERT INTO sample VALUES (:last) -- transaction terminates the statement
  `, { first: 'first', last: 'last' });
  expect(await db.query('SELECT value FROM sample ORDER BY rowid;')).toEqual([{ value: 'first' }, { value: 'last' }]);
}));

test('serializes writes across clients for one database', () => withStoreDir(async dir => {
  const dbPath = `${dir}/-serial.db`;
  const alias = `${dir}/alias.db`;
  let inFlight = 0;
  let peak = 0;
  const observed = {
    ...platform,
    proc: {
      ...platform.proc,
      async run(cmd: string, args: string[], opts?: RunOptions) {
        if (cmd !== '/usr/bin/sqlite3') return platform.proc.run(cmd, args, opts);
        expect(args.slice(0, 2)).toEqual(['-json', '--']);
        if (!opts?.input?.includes('INSERT')) return platform.proc.run(cmd, args, opts);
        peak = Math.max(peak, ++inFlight);
        try {
          return await platform.proc.run(cmd, args, opts);
        } finally {
          inFlight--;
        }
      },
    },
  };
  const first = createSqlite(observed, dbPath);
  await first.write('CREATE TABLE sample (seq INTEGER PRIMARY KEY, value TEXT NOT NULL);');
  await symlink(dbPath, alias);
  const second = createSqlite(observed, relative(process.cwd(), alias));
  const third = createSqlite(observed, `${dir}//./-serial.db`);
  const insert = 'INSERT INTO sample (value) VALUES (:value);';
  const pending = [
    first.write(insert, { value: 'a' }),
    second.write(insert, { value: null }),
    third.transaction(insert, { value: 'b' }),
    second.write(insert, { value: 'c' }),
  ];
  const read = second.query('SELECT value FROM sample ORDER BY seq;');
  expect((await Promise.allSettled(pending)).map(result => result.status)).toEqual([
    'fulfilled', 'rejected', 'fulfilled', 'fulfilled',
  ]);
  expect(await read).toEqual([{ value: 'a' }, { value: 'b' }, { value: 'c' }]);
  expect(peak).toBe(1);
}));

test('passes effective timeouts to realpath and sqlite3', () => withStoreDir(async dir => {
  const timeouts: Array<{ cmd: string; timeout: number | undefined }> = [];
  const observed = {
    ...platform,
    proc: {
      ...platform.proc,
      async run(cmd: string, args: string[], opts?: RunOptions) {
        timeouts.push({ cmd, timeout: opts?.timeout });
        return platform.proc.run(cmd, args, opts);
      },
    },
  };
  const db = createSqlite(observed, `${dir}/timed.db`);
  await db.query('SELECT 1 AS ok;');
  expect(timeouts.some(item => item.cmd === '/bin/realpath' && item.timeout === REALPATH_TIMEOUT_MS)).toBe(true);
  expect(timeouts.some(item => item.cmd === '/usr/bin/sqlite3' && item.timeout === SQLITE_TIMEOUT_MS)).toBe(true);
}));
