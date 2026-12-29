// The recent warnings and errors of every log stream, for the Diagnostics page.
import type { Platform } from '../../platform/contract.js';
import { LOG_STREAMS, logDirectory, logFileName, type LogEntry } from './logger.js';

/** `native` is written by the Rust host: panics and normal exits. */
const STREAM_FILES: Array<[string, number]> = [
  ...Object.entries(LOG_STREAMS).map(([name, { files }]): [string, number] => [name, files]),
  ['native', 2],
];

function parseProblem(line: string): LogEntry | null {
  try {
    const value = JSON.parse(line) as Partial<LogEntry> | null;
    if (!value || (value.level !== 'warn' && value.level !== 'error')) return null;
    return typeof value.time === 'string' && typeof value.event === 'string' ? value as LogEntry : null;
  } catch {
    // A line cut off by a crash is not worth failing the page over.
    return null;
  }
}

/** Newest first. An unreadable file is skipped. */
export async function readRecentProblems(platform: Pick<Platform, 'fs'>, limit = 20): Promise<LogEntry[]> {
  const folder = await logDirectory(platform);
  const found: LogEntry[] = [];
  for (const [stream, files] of STREAM_FILES) {
    for (let index = 0; index < files; index += 1) {
      const text = await platform.fs.readText(`${folder}/${logFileName(stream, index)}`).catch(() => '');
      for (const line of text.split('\n')) {
        const entry = line ? parseProblem(line) : null;
        if (entry) found.push(entry);
      }
      // Older files only matter while the newer ones do not fill the list.
      if (found.length >= limit * STREAM_FILES.length) break;
    }
  }
  return found.sort((a, b) => b.time.localeCompare(a.time)).slice(0, limit);
}
