// Local JSONL log in ~/.stasiunai/logs. Metadata only; nothing here is ever sent anywhere.
// Writing is best-effort: a failure is swallowed and never reaches the caller.
import type { Platform } from '../../platform/contract.js';
import { redactMessage, redactStack, scrub } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogArea = 'app' | 'ui' | 'turn' | 'cli' | 'db' | 'backup' | 'queue' | 'worktree';

/** The only things a log line may carry. Never add prompts, answers, file or tool contents. */
export interface LogFields {
  code?: string | undefined;
  chatId?: string | undefined;
  turnId?: string | undefined;
  durationMs?: number | undefined;
  agent?: string | undefined;
  command?: string | undefined;
  exitCode?: number | null | undefined;
  signal?: string | null | undefined;
  version?: string | undefined;
  platform?: string | undefined;
  count?: number | undefined;
  message?: string | undefined;
  stack?: string | undefined;
  model?: string | undefined;
  /** App context of one turn. Sent counts are estimates, usage counts come from the CLI. */
  contextMode?: 'on' | 'off' | undefined;
  sessionMode?: 'new' | 'resumed' | undefined;
  sentTotal?: number | undefined;
  sentInstructions?: number | undefined;
  sentContext?: number | undefined;
  sentExtensions?: number | undefined;
  sentDevice?: number | undefined;
  sentRequest?: number | undefined;
  sentSession?: number | undefined;
  inputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  outputTokens?: number | undefined;
  contextTokens?: number | undefined;
}

export interface LogEntry extends LogFields {
  time: string;
  level: LogLevel;
  area: LogArea;
  event: string;
}

/**
 * Each writing page owns its own files, so two of them never rotate the same file.
 * The file counts add up to the fixed total: 5 files of 2 MB.
 */
export const LOG_STREAMS = { app: { files: 3 }, host: { files: 2 } } as const;
export type LogStream = keyof typeof LOG_STREAMS;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

export async function logDirectory(platform: Pick<Platform, 'fs'>): Promise<string> {
  return `${await platform.fs.home()}/.stasiunai/logs`;
}

export const logFileName = (stream: string, index = 0): string => (
  index ? `${stream}.${index}.jsonl` : `${stream}.jsonl`
);

/** Error code, redacted message and redacted stack of anything thrown. */
export function errorFields(error: unknown, omit: readonly string[] = []): Pick<LogFields, 'code' | 'message' | 'stack'> {
  const value = (error && typeof error === 'object' ? error : { message: error }) as {
    code?: unknown; name?: unknown; message?: unknown; stack?: unknown;
  };
  const code = typeof value.code === 'string' && value.code ? value.code
    : typeof value.name === 'string' && value.name ? value.name : undefined;
  return {
    ...(code ? { code } : {}),
    message: redactMessage(value.message, omit),
    ...(value.stack ? { stack: redactStack(value.stack) } : {}),
  };
}

export interface LoggerOptions {
  maxFileBytes?: number;
  /** Lines held in memory while the platform is not ready or a write is running. */
  bufferLimit?: number;
  delayMs?: number;
  minLevel?: LogLevel;
}

export interface Logger {
  debug: (area: LogArea, event: string, fields?: LogFields) => void;
  info: (area: LogArea, event: string, fields?: LogFields) => void;
  warn: (area: LogArea, event: string, fields?: LogFields) => void;
  error: (area: LogArea, event: string, fields?: LogFields) => void;
  attach: (platform: Pick<Platform, 'fs'>, stream?: LogStream) => Promise<void>;
  flush: () => Promise<void>;
}

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const byteLength = (text: string): number => new TextEncoder().encode(text).length;

function clean(fields: LogFields): LogFields {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') result[key] = value;
    else if (key === 'message') result[key] = redactMessage(value);
    else if (key === 'stack') result[key] = redactStack(value);
    else result[key] = scrub(value).slice(0, 200);
  }
  return result as LogFields;
}

export function createLogger({
  maxFileBytes = MAX_FILE_BYTES, bufferLimit = 500, delayMs = 1_000, minLevel = 'info',
}: LoggerOptions = {}): Logger {
  const pending: string[] = [];
  let dropped = 0;
  let target: { platform: Pick<Platform, 'fs'>; stream: LogStream } | null = null;
  let size: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain = Promise.resolve();

  const line = (level: LogLevel, area: LogArea, event: string, fields: LogFields): string => (
    `${JSON.stringify({ time: new Date().toISOString(), level, area, event, ...clean(fields) })}\n`
  );

  async function rotate(platform: Pick<Platform, 'fs'>, directory: string, stream: LogStream): Promise<void> {
    for (let index = LOG_STREAMS[stream].files - 1; index > 0; index--) {
      const from = `${directory}/${logFileName(stream, index - 1)}`;
      if (await platform.fs.exists(from)) await platform.fs.rename(from, `${directory}/${logFileName(stream, index)}`);
    }
    size = 0;
  }

  async function write(): Promise<void> {
    if (!target || !pending.length) return;
    const { platform, stream } = target;
    const lines = pending.splice(0);
    if (dropped) lines.unshift(line('warn', 'app', 'log-dropped', { count: dropped }));
    dropped = 0;
    const directory = await logDirectory(platform);
    const current = `${directory}/${logFileName(stream)}`;
    await platform.fs.mkdirp(directory);
    size ??= await platform.fs.exists(current) ? byteLength(await platform.fs.readText(current)) : 0;
    let chunk = '';
    for (const text of lines) {
      const bytes = byteLength(text);
      if (size + bytes > maxFileBytes && size > 0) {
        if (chunk) await platform.fs.appendText(current, chunk);
        chunk = '';
        await rotate(platform, directory, stream);
      }
      chunk += text;
      size += bytes;
    }
    if (chunk) await platform.fs.appendText(current, chunk);
  }

  function flush(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    // Writes run one after another; a failed one drops its lines and measures the file again.
    chain = chain.then(write).catch(() => { size = null; });
    return chain;
  }

  function add(level: LogLevel, area: LogArea, event: string, fields: LogFields = {}): void {
    if (RANK[level] < RANK[minLevel]) return;
    try {
      pending.push(line(level, area, event, fields));
    } catch {
      return;
    }
    if (pending.length > bufferLimit) dropped += pending.splice(0, pending.length - bufferLimit).length;
    if (!target) return;
    if (level === 'error') void flush();
    else timer ??= setTimeout(() => { void flush(); }, delayMs);
  }

  return {
    debug: (area, event, fields) => add('debug', area, event, fields),
    info: (area, event, fields) => add('info', area, event, fields),
    warn: (area, event, fields) => add('warn', area, event, fields),
    error: (area, event, fields) => add('error', area, event, fields),
    attach(platform, stream = 'app') {
      target = { platform, stream };
      size = null;
      return flush();
    },
    flush,
  };
}

/** The log of this page. Lines written before `attach` wait in memory. */
export const appLog = createLogger();
