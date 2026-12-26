// Shared error classification and sanitization for turn failures across all CLI adapters.
import type { AgentId } from '../types.js';

export const CLI_MISSING_CODE = 'ECLIMISSING';
export const CLI_AUTH_CODE = 'ECLIAUTH';
export const CLI_BROKEN_CODE = 'ECLIBROKEN';
export const CWD_MISSING_CODE = 'ECWDMISSING';
export const EMPTY_RESULT_CODE = 'EEMPTY';

export const EMPTY_RESULT_MESSAGE = 'CLI selesai tanpa hasil yang dapat dibaca.';

const LOGIN_COMMANDS: Readonly<Record<string, string>> = {
  claude: 'claude auth login',
  codex: 'codex login',
  agy: 'agy login',
};

/** Terminal command used to authenticate the given CLI agent. */
export function loginCommandFor(agent: AgentId | string | undefined): string {
  if (!agent) return '';
  return Object.hasOwn(LOGIN_COMMANDS, agent) ? LOGIN_COMMANDS[agent] : '';
}

const TOOL_OR_MCP_CONTEXT = /\b(?:mcp|tool|server|plugin|webhook|api\.github\.com|github|gitlab|jira|slack|notion|linear|supabase|vercel|netlify|stripe)\b/i;

const CLI_AUTH_STRONG = /\b(?:authentication required|not logged in|login required|please run [`'"]?(?:claude|codex|agy)\b[^`'"\n]*login|please (?:log ?in|sign ?in)|sign ?in to continue|belum login|masuk ke akun cli|invalid api key|missing api key|no credentials found|oauth (?:token )?(?:expired|invalid|revoked)|refresh token (?:expired|invalid|revoked))\b/i;

const CLI_AUTH_CODE_MATCH = /^(?:ECLIAUTH|UNAUTHENTICATED|AUTH_REQUIRED)$/i;

const CLI_AUTH_PROVIDER_401 = /\b(?:401|unauthorized)\b[\s\S]{0,80}\b(?:anthropic|openai|chatgpt|google|antigravity|claude|codex|agy)\b|\b(?:anthropic|openai|chatgpt|google|antigravity|claude|codex|agy)\b[\s\S]{0,80}\b(?:401|unauthorized)\b/i;

/**
 * Whether a CLI failure indicates the agent itself is not signed in.
 * Tool/MCP HTTP 401 errors are explicitly excluded so they never masquerade as CLI logout.
 */
export function isCliAuthError(_agent: AgentId | string | undefined, code: unknown, message: unknown): boolean {
  const codeText = typeof code === 'string' ? code.trim() : '';
  const msgText = typeof message === 'string' ? message : '';
  if (CLI_AUTH_CODE_MATCH.test(codeText)) return true;
  if (!msgText && !codeText) return false;
  if (CLI_AUTH_STRONG.test(msgText)) return true;
  if (TOOL_OR_MCP_CONTEXT.test(msgText)) return false;
  if (CLI_AUTH_PROVIDER_401.test(msgText)) return true;
  return false;
}

const CLI_BROKEN_CODES = new Set(['EACCES', 'EPERM', 'ENOEXEC', CLI_BROKEN_CODE]);
const CLI_BROKEN_PATTERN = /\b(?:EACCES|ENOEXEC|posix_spawn\b.*(?:permission denied|exec format error)|cannot execute binary|exec format error|bad cpu type in executable)\b/i;

/** Whether a process spawn/exec failure means the CLI binary exists but cannot be executed. */
export function isCliBrokenError(code: unknown, message: unknown): boolean {
  const codeText = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (CLI_BROKEN_CODES.has(codeText)) return true;
  const msgText = typeof message === 'string' ? message : '';
  return CLI_BROKEN_PATTERN.test(msgText);
}

/** Whether a failure error represents a missing working directory. */
export function isCwdMissingError(code: unknown): boolean {
  return typeof code === 'string' && code.trim().toUpperCase() === CWD_MISSING_CODE;
}

/** Redact tokens/secrets and cap overly long raw CLI output before showing it in the UI. */
export function sanitizeErrorMessage(message: string, maxLength = 600): string {
  const redacted = message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [disembunyikan]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{20,})\b/g, '[token disembunyikan]')
    .replace(/[A-Za-z0-9+/_=-]{256,}/g, '[payload disembunyikan]')
    .trim();
  if (redacted.length <= maxLength) return redacted;
  return redacted.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}
