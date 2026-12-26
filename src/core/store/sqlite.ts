import type { Platform } from '../../platform/contract.js';

export type SqlValue = string | number | boolean | null;
export type SqlParameters = Record<string, SqlValue>;

/** One row from `sqlite3 -json`. Callers pass the row type they expect; the shape is trusted SQL output. */
export type SqlRow = Record<string, unknown>;

export interface SqliteClient {
  query: <T = SqlRow>(sql: string, params?: SqlParameters) => Promise<T[]>;
  write: <T = SqlRow>(sql: string, params?: SqlParameters) => Promise<T[]>;
  transaction: <T = SqlRow>(sql: string, params?: SqlParameters) => Promise<T[]>;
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
  if (parent.code !== 0 || parent.truncated) throw new Error('Folder database SQLite tidak ditemukan.');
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

  async function run<T>(path: string, sql: string, params: SqlParameters): Promise<T[]> {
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
    const result = await platform.proc.run('/usr/bin/sqlite3', ['-json', '--', path], { input, timeout: SQLITE_TIMEOUT_MS });
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || `SQLite berhenti (${result.signal ?? result.code}).`);
    }
    if (result.truncated) throw new Error('Keluaran SQLite terpotong.');
    return parseRows<T>(result.stdout.trim());
  }

  function write<T>(sql: string, params: SqlParameters): Promise<T[]> {
    return schedule(path => {
      const result = (writes.get(path) ?? Promise.resolve()).then(() => run<T>(path, sql, params));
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
    query<T>(sql: string, params: SqlParameters = {}): Promise<T[]> {
      return schedule(async path => {
        await writes.get(path);
        return run<T>(path, sql, params);
      });
    },
    write<T>(sql: string, params: SqlParameters = {}): Promise<T[]> {
      return write<T>(sql, params);
    },
    transaction<T>(sql: string, params: SqlParameters = {}): Promise<T[]> {
      // With .bail on, a failed statement exits before COMMIT and SQLite rolls back.
      return write<T>(`BEGIN IMMEDIATE;\n${sql}\n;\nCOMMIT;`, params);
    },
  };
}
