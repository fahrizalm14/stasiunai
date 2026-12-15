/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {ReturnType<typeof import('./sqlite.js').createSqlite>} Sqlite */

// Explicit manifest so the same migration assets load in Node and the browser.
const migrations = ['001_init.sql', '002_sidebar.sql', '003_handoff.sql', '004_session_memory.sql'];

/** @param {Platform} platform @param {string} filename */
async function readMigration(platform, filename) {
  const url = new URL(`./migrations/${filename}`, import.meta.url);
  if (url.protocol === 'file:' && platform.kind === 'node') {
    return platform.fs.readText(decodeURIComponent(url.pathname));
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Migrasi SQLite gagal dimuat: ${filename} (${response.status}).`);
  return response.text();
}

/** @param {Platform} platform @param {Sqlite} db */
export async function migrate(platform, db) {
  const [journal] = await db.write('PRAGMA journal_mode=WAL;');
  if (journal?.journal_mode !== 'wal') throw new Error('Mode WAL SQLite gagal diaktifkan.');
  await db.write('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);');
  const applied = new Set((await db.query('SELECT version FROM schema_version;')).map(row => row.version));

  for (const filename of migrations) {
    const version = Number(filename.split('_', 1)[0]);
    if (applied.has(version)) continue;
    const sql = await readMigration(platform, filename);
    try {
      // Claim the version inside the same transaction, before running the DDL.
      await db.transaction(`INSERT INTO schema_version (version) VALUES (:version);\n${sql}`, { version });
    } catch (error) {
      // A concurrent opener may have committed this version after our read.
      const current = await db.query('SELECT version FROM schema_version WHERE version = :version;', { version });
      if (!current.length) throw error;
    }
  }
}
