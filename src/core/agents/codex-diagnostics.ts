import type { AgentEvent } from '../types.js';
import { record } from './cli-data.js';

export function resumeWarning(error: unknown): Extract<AgentEvent, { type: "info" }> | null {
  const message = typeof error === 'string' ? error : record(error).message;
  return typeof message === 'string' && /^(?:\[ECLI\]\s*)?This session was recorded with model .+ but is resuming with /i.test(message.trim())
    ? { type: 'info', message: message.trim() } : null;
}

// Rust tracing records may contain full shell commands and multiline tool payloads.
const internalLog = /^(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:TRACE|DEBUG|INFO|WARN|ERROR)\s+[\w-]+::/;
const stdinNotice = /^Reading additional input from stdin(?:\.|…|$)/i;

/** Keep only recognized notices after success. On failure preserve plain CLI errors. */
export function codexDiagnostics(stderr: string, { failed = false, truncated = false } = {}) {
  const result = [];
  // A bounded buffer may start mid-command, with its log prefix already lost.
  let inTrace = truncated;
  if (truncated) stderr = stderr.replace(/^[^\r\n]*/, '');
  for (const raw of stderr.split(/[\r\n]+/)) {
    const line = raw.replace(/\x1b\[[\d;]*m/g, '').trim();
    if (!line || stdinNotice.test(line)) continue;
    if (internalLog.test(line)) {
      inTrace = true;
      continue;
    }
    if (resumeWarning(line)) {
      if (!failed) result.push(line);
      continue;
    }
    if (!failed) continue;
    if (inTrace && !/^(?:error:|fatal:|429\b|usage limit\b|rate limit\b)/i.test(line)) continue;
    result.push(line);
  }
  return result;
}
