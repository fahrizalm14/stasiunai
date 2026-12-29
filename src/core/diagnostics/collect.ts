// What the Diagnostics page shows. Each part is collected on its own, so a missing CLI or a
// database that will not open never keeps the rest from appearing. Reads only.
import type { Platform } from '../../platform/contract.js';
import { cliMissingError, isCliMissingError, locateCli, type CliName } from '../agents/cli-locate.js';
import { APP_VERSION } from '../app-version.js';
import { readRecentProblems } from '../log/read.js';
import { logDirectory, type LogEntry } from '../log/logger.js';
import { redactMessage, scrub } from '../log/redact.js';
import { measureStorage, type StorageUsage } from '../storage-usage.js';

export interface CliCheck {
  agent: CliName;
  name: string;
  status: 'ok' | 'missing' | 'broken';
  path: string;
  version: string;
}

export interface DatabaseCheck {
  status: 'ok' | 'damaged' | 'absent' | 'unreadable';
  detail: string;
}

export interface Diagnostics {
  collectedAt: string;
  appVersion: string;
  platform: string;
  macos: string;
  clis: CliCheck[];
  database: DatabaseCheck;
  storage: StorageUsage[] | null;
  problems: LogEntry[];
  /** The absolute log folder, for the open button. Never put it in the report. */
  logFolder: string;
}

const CLI_NAMES: Record<CliName, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
const VERSION_TIMEOUT_MS = 15_000;
const CHECK_TIMEOUT_MS = 60_000;

/** Redaction for everything shown or exported; `home` may live outside /Users. */
function cleaner(home: string): (text: string) => string {
  return text => scrub(home.length > 1 ? String(text).split(home).join('~') : String(text));
}

async function checkCli(platform: Platform, agent: CliName, clean: (text: string) => string): Promise<CliCheck> {
  const check: CliCheck = { agent, name: CLI_NAMES[agent], status: 'broken', path: '', version: '' };
  try {
    const { command, prefix } = await locateCli(platform, agent);
    const program = prefix.at(-1) ?? command;
    check.path = clean(program);
    if (!await platform.fs.exists(program)) throw cliMissingError(agent);
    const result = await platform.proc.run(command, [...prefix, '--version'], { timeout: VERSION_TIMEOUT_MS });
    if (result.code === 0) {
      check.status = 'ok';
      check.version = clean(result.stdout.trim().split('\n')[0] ?? '').slice(0, 80);
    }
  } catch (error) {
    if (isCliMissingError(error)) check.status = 'missing';
  }
  return check;
}

async function checkDatabase(platform: Platform, home: string, clean: (text: string) => string): Promise<DatabaseCheck> {
  const path = `${home}/.stasiunai/stasiunai.db`;
  try {
    if (!await platform.fs.exists(path)) return { status: 'absent', detail: '' };
    const result = await platform.proc.run('/usr/bin/sqlite3',
      ['-batch', '-init', '/dev/null', '-readonly', '--', path, 'PRAGMA quick_check(1);'], { timeout: CHECK_TIMEOUT_MS });
    const output = result.stdout.trim();
    if (result.code === 0 && output === 'ok') return { status: 'ok', detail: '' };
    const damaged = result.code === 0 || /malformed|not a database|corrupt/i.test(result.stderr);
    return { status: damaged ? 'damaged' : 'unreadable', detail: clean(redactMessage(result.stderr || output)) };
  } catch (error) {
    return { status: 'unreadable', detail: clean(redactMessage(error instanceof Error ? error.message : error)) };
  }
}

async function macosVersion(platform: Platform): Promise<string> {
  try {
    const result = await platform.proc.run('/usr/bin/sw_vers', ['-productVersion'], { timeout: VERSION_TIMEOUT_MS });
    return result.code === 0 ? result.stdout.trim().slice(0, 40) : '';
  } catch {
    return '';
  }
}

export async function collectDiagnostics(platform: Platform): Promise<Diagnostics> {
  const home = await platform.fs.home();
  const clean = cleaner(home);
  const [macos, clis, database, storage, problems, logFolder] = await Promise.all([
    macosVersion(platform),
    Promise.all((Object.keys(CLI_NAMES) as CliName[]).map(agent => checkCli(platform, agent, clean))),
    checkDatabase(platform, home, clean),
    measureStorage(platform).catch(() => null),
    readRecentProblems(platform).catch(() => []),
    logDirectory(platform),
  ]);
  return {
    collectedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    platform: platform.kind,
    macos,
    clis,
    database,
    storage,
    // Written redacted already; cleaned again because the files can hold anything by now.
    problems: problems.map(entry => ({
      ...entry,
      ...(entry.message ? { message: clean(redactMessage(entry.message)) } : {}),
      ...(entry.stack ? { stack: clean(String(entry.stack)) } : {}),
    })),
    logFolder,
  };
}
