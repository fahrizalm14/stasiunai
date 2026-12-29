// Plain-text summary and report. They carry only what `collectDiagnostics` returns (already
// redacted), and never the absolute log folder.
import { formatBytes } from '../format-bytes.js';
import { scrub } from '../log/redact.js';
import type { LogEntry } from '../log/logger.js';
import type { StorageKind } from '../storage-usage.js';
import type { CliCheck, DatabaseCheck, Diagnostics } from './collect.js';

const SUMMARY_PROBLEMS = 5;

const CLI_STATUS: Record<CliCheck['status'], string> = {
  ok: 'terpasang', missing: 'belum terpasang', broken: 'tidak bisa dijalankan',
};
const DATABASE_STATUS: Record<DatabaseCheck['status'], string> = {
  ok: 'baik', damaged: 'rusak', absent: 'belum ada', unreadable: 'tidak bisa dibuka',
};
const STORAGE_LABEL: Record<StorageKind, string> = {
  database: 'Database', artifacts: 'Artefak', uploads: 'Unggahan', worktrees: 'Worktree', backups: 'Cadangan',
};

export function cliLine(cli: CliCheck): string {
  const version = cli.version ? ` ${cli.version}` : '';
  const path = cli.path ? ` (${cli.path})` : '';
  return `${cli.name}: ${CLI_STATUS[cli.status]}${version}${path}`;
}

export function databaseLine(database: DatabaseCheck): string {
  return `${DATABASE_STATUS[database.status]}${database.detail ? ` — ${database.detail}` : ''}`;
}

export function storageLines(data: Diagnostics): string[] {
  return data.storage?.map(item => `${STORAGE_LABEL[item.kind]}: ${item.bytes === null ? 'tidak diketahui' : formatBytes(item.bytes)}`) ?? ['tidak diketahui'];
}

export function problemLine(entry: LogEntry): string {
  const details = [entry.code, entry.agent, entry.exitCode != null ? `kode keluar ${entry.exitCode}` : '']
    .filter(Boolean).join(', ');
  const message = entry.message ? `: ${entry.message}` : '';
  return `${entry.time} ${entry.level} ${entry.area}/${entry.event}${details ? ` [${details}]` : ''}${message}`;
}

function header(data: Diagnostics): string[] {
  return [
    `StasiunAI ${data.appVersion} (${data.platform})`,
    `macOS ${data.macos || 'tidak diketahui'}`,
    ...data.clis.map(cliLine),
    `Database: ${databaseLine(data.database)}`,
  ];
}

/** Short enough to paste into a chat or an issue. */
export function formatSummary(data: Diagnostics): string {
  const recent = data.problems.slice(0, SUMMARY_PROBLEMS).map(problemLine);
  return scrub([...header(data), '', 'Error terakhir:', ...(recent.length ? recent : ['Tidak ada.'])].join('\n'));
}

export function formatReport(data: Diagnostics): string {
  const problems = data.problems.flatMap(entry => {
    const context = [entry.chatId && `chat ${entry.chatId}`, entry.turnId && `giliran ${entry.turnId}`]
      .filter(Boolean).join(', ');
    return [
      problemLine(entry),
      ...(context ? [`  ${context}`] : []),
      ...(entry.stack ? entry.stack.split('\n').map(line => `    ${line}`) : []),
    ];
  });
  return scrub([
    'Laporan diagnostik StasiunAI',
    `Dibuat: ${data.collectedAt}`,
    '',
    ...header(data),
    '',
    'Penyimpanan:',
    ...storageLines(data),
    '',
    'Peringatan dan error terakhir:',
    ...(problems.length ? problems : ['Tidak ada.']),
    '',
  ].join('\n'));
}
