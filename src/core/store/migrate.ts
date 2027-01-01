import init001 from './migrations/001_init.js';
import init002 from './migrations/002_sidebar.js';
import init003 from './migrations/003_handoff.js';
import init004 from './migrations/004_session_memory.js';
import init005 from './migrations/005_workspace.js';
import init006 from './migrations/006_answer_offset.js';
import init007 from './migrations/007_tasks.js';
import init008 from './migrations/008_compact_context.js';
import init009 from './migrations/009_handoff_reuse.js';
import init010 from './migrations/010_conversation_folder.js';
import init011 from './migrations/011_project_worktree.js';
import init012 from './migrations/012_project_worktree_setup.js';
import init013 from './migrations/013_conversation_permission.js';
import init014 from './migrations/014_permission_ask.js';
import init017 from './migrations/017_chat_git_base.js';
import init020 from './migrations/020_chat_pull_requests.js';
import init021 from './migrations/021_message_steps.js';
import init023 from './migrations/023_folder_membership.js';
import init022 from './migrations/022_chat_folders.js';
import init024 from './migrations/024_project_pin.js';
import { storageError, type SqliteClient, type SqlParameters } from './sqlite.js';
import { appLog, errorFields } from '../log/logger.js';

/**
 * `foreignKeysOff` runs the migration in a session where foreign keys are disabled, for table rebuilds.
 */
export interface Migration {
  version: number;
  sql: string;
  foreignKeysOff?: boolean;
}

// A migration can rewrite the whole history, which takes longer than a normal query on a large database.
const MIGRATION_TIMEOUT_MS = 120_000;

// Migrations are bundled as modules: the published desktop app cannot fetch .sql files at runtime.
export const migrations: Migration[] = [
  { version: 1, sql: init001 },
  { version: 2, sql: init002 },
  { version: 3, sql: init003 },
  { version: 4, sql: init004 },
  { version: 5, sql: init005 },
  { version: 6, sql: init006 },
  { version: 7, sql: init007 },
  { version: 8, sql: init008 },
  { version: 9, sql: init009 },
  { version: 10, sql: init010 },
  { version: 11, sql: init011 },
  { version: 12, sql: init012 },
  { version: 13, sql: init013 },
  { version: 14, sql: init014, foreignKeysOff: true },
  { version: 15, sql: `
    DELETE FROM conversations_fts;
    INSERT INTO conversations_fts (rowid, title) SELECT rowid, title FROM conversations;
  ` },
  { version: 16, sql: 'ALTER TABLE turn_queue ADD COLUMN network_access INTEGER NOT NULL DEFAULT 0 CHECK(network_access IN (0, 1));' },
  { version: 17, sql: init017 },
  { version: 18, sql: 'ALTER TABLE turn_queue ADD COLUMN mcp_access INTEGER NOT NULL DEFAULT 0 CHECK(mcp_access IN (0, 1));' },
  { version: 19, sql: 'ALTER TABLE turn_queue ADD COLUMN continuation TEXT;' },
  { version: 20, sql: init020 },
  { version: 21, sql: init021 },
  { version: 22, sql: init022 },
  { version: 23, sql: init023 },
  { version: 24, sql: init024 },
];

export async function checkSchema(db: SqliteClient, list: Migration[] = migrations): Promise<number[]> {
  const versions = await db.inspectSchema();
  if (versions.some(version => version > Math.max(0, ...list.map(item => item.version)))) {
    throw storageError('EDBNEWER', 'Database requires a newer version of StasiunAI.');
  }
  return versions;
}

export async function migrate(db: SqliteClient, list: Migration[] = migrations,
  prepare22?: () => Promise<SqlParameters>,
): Promise<void> {
  const applied = new Set(await checkSchema(db, list));
  const [journal] = await db.write<{ journal_mode?: string }>('PRAGMA journal_mode=WAL;');
  if (journal?.journal_mode !== 'wal') throw storageError('EDBACCESS', 'Mode WAL SQLite gagal diaktifkan.');
  await db.transaction('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);');

  for (const { version, sql, foreignKeysOff } of list) {
    if (applied.has(version)) continue;
    try {
      if (foreignKeysOff) {
        // PRAGMA foreign_keys is a no-op inside a transaction, so it is set in the same session before BEGIN.
        // Each write starts a fresh session with foreign keys on; the script's own COMMIT ends this one.
        await db.write(`PRAGMA foreign_keys=OFF;\nBEGIN IMMEDIATE;\nINSERT INTO schema_version (version) VALUES (:version);\n${sql}\n;\nCOMMIT;`, { version });
        continue;
      }
      const params = version === 22 ? await prepare22?.() ?? { locations: '[]', projects: '[]', projectsRoot: null } : {};
      // Claim the version inside the same transaction, before running the DDL.
      await db.transaction(`INSERT INTO schema_version (version) VALUES (:version);\n${sql}`, { ...params, version },
        { timeout: MIGRATION_TIMEOUT_MS });
    } catch (error) {
      // A concurrent opener may have committed this version after our read.
      const current = await db.query('SELECT version FROM schema_version WHERE version = :version;', { version });
      if (!current.length) {
        appLog.error('db', 'migration-failed', { version: String(version), ...errorFields(error) });
        throw error;
      }
    }
  }
  const pending = list.filter(item => !applied.has(item.version));
  if (pending.length) appLog.info('db', 'migrated', { count: pending.length, version: String(pending.at(-1)!.version) });
}
