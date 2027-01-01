import type { Platform } from '../../platform/contract.js';
import { appLog, errorFields } from '../log/logger.js';

export type SqlValue = string | number | boolean | null;
export type SqlParameters = Record<string, SqlValue>;

/** One row from `sqlite3 -json`. Callers pass the row type they expect; the shape is trusted SQL output. */
export type SqlRow = Record<string, unknown>;

export interface SqliteClient {
  inspectSchema: () => Promise<number[]>;
  query: <T = SqlRow>(sql: string, params?: SqlParameters) => Promise<T[]>;
  write: <T = SqlRow>(sql: string, params?: SqlParameters) => Promise<T[]>;
  transaction: <T = SqlRow>(sql: string, params?: SqlParameters, options?: { timeout?: number }) => Promise<T[]>;
}

export function storageError(code: string, message: string, cause?: unknown) {
  return Object.assign(new Error(message, { cause }), { code });
}

export function classifyStorageError(error: unknown): unknown {
  const { message = '', code } = (error ?? {}) as { message?: string; code?: string };
  if (/^EDB|^ELOCKED$|^EBACKUP$/.test(code ?? '')) return error;
  if (/not a database|database (?:disk image is malformed|corrupt)|SQLITE_(?:CORRUPT|NOTADB)/i.test(message)) {
    return storageError('EDBCORRUPT', message, error);
  }
  if (code === 'ENOSPC' || /database or disk is full|disk full|no space left|SQLITE_FULL/i.test(message)) {
    return storageError('EDBFULL', message, error);
  }
  if (['EACCES', 'EPERM', 'EROFS', 'ENOTDIR'].includes(code ?? '') ||
      /\b(?:EACCES|EPERM|EROFS|ENOTDIR)\b|unable to open database file|read[ -]?only|permission denied|operation not permitted/i.test(message)) {
    return storageError('EDBACCESS', message, error);
  }
  return error;
}

export function sqliteFileUri(path: string): string {
  return 'file:' + path.split('/').map(encodeURIComponent).join('/');
}

async function inspectSchema(platform: Platform, path: string): Promise<number[]> {
  if (!await platform.fs.exists(path)) return [];

  async function read(file: string, mode: 'immutable=1' | 'mode=ro' | 'mode=rw'): Promise<number[]> {
    const args = ['-batch', '-init', '/dev/null', '-json', '--', sqliteFileUri(file) + '?' + mode];
    const result = await platform.proc.run('/usr/bin/sqlite3', args, {
      input: `.bail on
PRAGMA trusted_schema=OFF;
SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_version';
`,
      timeout: SQLITE_TIMEOUT_MS,
    });
    if (result.code !== 0 || result.truncated) throw classifyStorageError(new Error(result.stderr.trim() || 'SQLite schema check failed.'));
    if (!parseRows(result.stdout).length) return [];
    const versions = await platform.proc.run('/usr/bin/sqlite3', [...args, 'PRAGMA trusted_schema=OFF; SELECT version FROM schema_version;'],
      { timeout: SQLITE_TIMEOUT_MS });
    if (versions.code !== 0 || versions.truncated) throw classifyStorageError(new Error(versions.stderr.trim() || 'SQLite version check failed.'));
    return parseRows<{ version: number }>(versions.stdout).map(row => row.version);
  }

  const sidecars = (await Promise.all(['-wal', '-journal'].map(async suffix =>
    await platform.fs.exists(path + suffix) ? suffix : null))).filter(suffix => suffix !== null);
  if (!sidecars.length) return read(path, 'immutable=1');

  // Read WAL frames on an isolated copy because opening a live WAL can write its shared-memory index.
  const folder = path.slice(0, path.lastIndexOf('/'));
  const snapshot = `${folder}/.schema-check-${crypto.randomUUID()}`;
  const copy = `${snapshot}/stasiunai.db`;
  async function command(executable: string, args: string[]): Promise<void> {
    const result = await platform.proc.run(executable, args, { timeout: 120_000 });
    if (result.code !== 0 || result.truncated) throw classifyStorageError(new Error(result.stderr.trim() || 'SQLite snapshot failed.'));
  }
  await command('/bin/mkdir', ['-m', '700', snapshot]);
  try {
    await command('/bin/cp', ['--', path, copy]);
    for (const suffix of sidecars) {
      try { await command('/bin/cp', ['--', path + suffix, copy + suffix]); }
      catch (error) {
        if (await platform.fs.exists(path + suffix)) throw error;
        // A concurrent checkpoint can remove the sidecar after the main file was copied.
        return read(path, 'immutable=1');
      }
    }
    return await read(copy, sidecars.includes('-journal') ? 'mode=rw' : 'mode=ro');
  } finally {
    await command('/bin/rm', ['-f', '--', copy, copy + '-wal', copy + '-shm', copy + '-journal']);
    await command('/bin/rmdir', ['--', snapshot]);
  }
}

const utf8 = new TextEncoder();
const SQLITE_BUSY_TIMEOUT_MS = 5_000;
export const SQLITE_TIMEOUT_MS = 10_000;
export const REALPATH_TIMEOUT_MS = 5_000;
const writes = new Map<string, Promise<unknown>>();
let registration: Promise<unknown> = Promise.resolve();

/** Resolve the database itself when it exists, or its directory before creation. */
async function canonicalPath(platform: Platform, path: string): Promise<string> {
  if (path === '~' || path.startsWith('~/')) path = (await platform.fs.home()) + path.slice(1);
  const resolve = (target: string) =>
    platform.proc.run('/bin/realpath', ['-q', '--', target], { timeout: REALPATH_TIMEOUT_MS });
  const file = await resolve(path);
  if (file.code === 0 && !file.truncated) return file.stdout.replace(/\n$/, '');

  const slash = path.lastIndexOf('/');
  const parent = await resolve(slash < 0 ? '.' : path.slice(0, slash) || '/');
  if (parent.code !== 0 || parent.truncated) throw storageError('EDBACCESS', 'Folder database SQLite tidak ditemukan.');
  return parent.stdout.replace(/\n$/, '').replace(/\/$/, '') + '/' + path.slice(slash + 1);
}

/**
 * Quote a value for the sqlite3 shell's .parameter set expression parser.
 */
export function quoteParameter(value: SqlValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') throw new TypeError('Nilai parameter SQLite tidak didukung.');

  // The shell parses dot commands one line at a time, before SQL parsing.
  // Hex keeps all input bytes inside one SQL literal in one shell argument.
  let hex = '';
  for (const byte of utf8.encode(value)) hex += byte.toString(16).padStart(2, '0');
  return `"CAST(X'${hex}' AS TEXT)"`;
}

function bindParameters(params: SqlParameters): string[] {
  return Object.entries(params).map(([name, value]) => {
    if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name)) {
      throw new TypeError('Nama parameter SQLite tidak valid.');
    }
    return `.parameter set :${name} ${quoteParameter(value)}`;
  });
}

/** Parse `sqlite3 -json` output. Empty output means no rows; anything else must be a JSON array. */
function parseRows<T>(stdout: string): T[] {
  if (!stdout.trim()) return [];
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) throw new Error('Keluaran SQLite bukan daftar baris.');
  return parsed as T[];
}

/**
 * Create a client for an app-owned database, trusted SQL and bound parameters.
 * Each call can return one result set. Use transaction for multi-statement writes.
 */
export function createSqlite(platform: Platform, dbPath: string): SqliteClient {
  type Settled = { ok: true; value: string } | { ok: false; error: unknown };

  let pathPromise: Promise<string> | undefined;

  function schedule<T>(operation: (path: string) => Promise<T>): Promise<T> {
    pathPromise ??= canonicalPath(platform, dbPath);
    // Register in call order even if a path alias takes longer to resolve.
    const path = pathPromise.then(
      (value): Settled => ({ ok: true, value }),
      (error: unknown): Settled => ({ ok: false, error }),
    );
    const queued = registration.then(async () => {
      const resolved = await path;
      if (resolved.ok === false) {
        pathPromise = undefined;
        throw resolved.error;
      }
      return { result: operation(resolved.value) };
    });
    registration = queued.then(() => {}, () => {});
    return queued.then(({ result }) => result);
  }

  async function run<T>(path: string, sql: string, params: SqlParameters, timeout = SQLITE_TIMEOUT_MS): Promise<T[]> {
    const input = [
      '.bail on',
      `.timeout ${SQLITE_BUSY_TIMEOUT_MS}`,
      'PRAGMA foreign_keys=ON;',
      'PRAGMA trusted_schema=OFF;',
      '.parameter init',
      ...bindParameters(params),
      sql,
      '',
    ].join('\n');
    const result = await platform.proc.run('/usr/bin/sqlite3', ['-json', '--', path], { input, timeout });
    if (result.code !== 0) {
      const failure = new Error(result.stderr.trim() || `SQLite berhenti (${result.signal ?? result.code}).`);
      const classified = classifyStorageError(failure);
      const { code } = errorFields(classified);
      appLog.error('db', 'sqlite-failed', { ...errorFields(failure), code, exitCode: result.code, signal: result.signal });
      throw classified;
    }
    if (result.truncated) throw new Error('Keluaran SQLite terpotong.');
    return parseRows<T>(result.stdout.trim());
  }

  function write<T>(sql: string, params: SqlParameters, timeout?: number): Promise<T[]> {
    return schedule(path => {
      const result = (writes.get(path) ?? Promise.resolve()).then(() => run<T>(path, sql, params, timeout));
      // Keep the queue usable after a failed write.
      const tail = result.then(() => {}, () => {});
      writes.set(path, tail);
      void tail.then(() => {
        if (writes.get(path) === tail) writes.delete(path);
      });
      return result;
    });
  }

  return {
    inspectSchema: () => schedule(async path => {
      await writes.get(path);
      return inspectSchema(platform, path);
    }),
    query<T>(sql: string, params: SqlParameters = {}): Promise<T[]> {
      return schedule(async path => {
        await writes.get(path);
        return run<T>(path, sql, params);
      });
    },
    write<T>(sql: string, params: SqlParameters = {}): Promise<T[]> {
      return write<T>(sql, params);
    },
    transaction<T>(sql: string, params: SqlParameters = {}, { timeout }: { timeout?: number } = {}): Promise<T[]> {
      // With .bail on, a failed statement exits before COMMIT and SQLite rolls back.
      return write<T>(`BEGIN IMMEDIATE;\n${sql}\n;\nCOMMIT;`, params, timeout);
    },
  };
}
