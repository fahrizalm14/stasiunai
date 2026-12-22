/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {string | number | boolean | null} SqlValue */
/** @typedef {Record<string, SqlValue>} SqlParameters */

const utf8 = new TextEncoder();
const SQLITE_BUSY_TIMEOUT_MS = 5_000;
export const SQLITE_TIMEOUT_MS = 10_000;
export const REALPATH_TIMEOUT_MS = 5_000;
/** @type {Map<string, Promise<void>>} */
const writes = new Map();
let registration = Promise.resolve();

/**
 * Resolve the database itself when it exists, or its directory before creation.
 * @param {Platform} platform @param {string} path
 */
async function canonicalPath(platform, path) {
  if (path === '~' || path.startsWith('~/')) path = (await platform.fs.home()) + path.slice(1);
  const resolve = target => platform.proc.run('/bin/realpath', ['-q', '--', target], { timeout: REALPATH_TIMEOUT_MS });
  const file = await resolve(path);
  if (file.code === 0 && !file.truncated) return file.stdout.replace(/\n$/, '');

  const slash = path.lastIndexOf('/');
  const parent = await resolve(slash < 0 ? '.' : path.slice(0, slash) || '/');
  if (parent.code !== 0 || parent.truncated) throw new Error('Folder database SQLite tidak ditemukan.');
  return parent.stdout.replace(/\n$/, '').replace(/\/$/, '') + '/' + path.slice(slash + 1);
}

/**
 * Quote a value for the sqlite3 shell's .parameter set expression parser.
 * @param {SqlValue} value
 */
export function quoteParameter(value) {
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

/** @param {SqlParameters} params */
function bindParameters(params) {
  return Object.entries(params).map(([name, value]) => {
    if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name)) {
      throw new TypeError('Nama parameter SQLite tidak valid.');
    }
    return `.parameter set :${name} ${quoteParameter(value)}`;
  });
}

/**
 * Create a client for an app-owned database, trusted SQL and bound parameters.
 * Each call can return one result set. Use transaction for multi-statement writes.
 * @param {Platform} platform
 * @param {string} dbPath
 */
export function createSqlite(platform, dbPath) {
  let pathPromise;

  function schedule(operation) {
    pathPromise ??= canonicalPath(platform, dbPath);
    // Register in call order even if a path alias takes longer to resolve.
    const path = pathPromise.then(value => ({ value }), error => ({ error }));
    const queued = registration.then(async () => {
      const resolved = await path;
      if ('error' in resolved) {
        pathPromise = undefined;
        throw resolved.error;
      }
      return { result: operation(resolved.value) };
    });
    registration = queued.then(() => {}, () => {});
    return queued.then(({ result }) => result);
  }

  /** @param {string} path @param {string} sql @param {SqlParameters} params */
  async function run(path, sql, params) {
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
    return result.stdout.trim() ? JSON.parse(result.stdout) : [];
  }

  /** @param {string} sql @param {SqlParameters} [params] */
  function write(sql, params = {}) {
    return schedule(path => {
      const result = (writes.get(path) ?? Promise.resolve()).then(() => run(path, sql, params));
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
    /** @param {string} sql @param {SqlParameters} [params] */
    query(sql, params = {}) {
      return schedule(async path => {
        await writes.get(path);
        return run(path, sql, params);
      });
    },
    write,
    /** @param {string} sql @param {SqlParameters} [params] */
    transaction(sql, params = {}) {
      // With .bail on, a failed statement exits before COMMIT and SQLite rolls back.
      return write(`BEGIN IMMEDIATE;\n${sql}\n;\nCOMMIT;`, params);
    },
  };
}
