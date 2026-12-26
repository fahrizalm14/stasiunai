// Read quota from the local CLIs: Codex rollout transcripts and `agy usage`. No credential files are opened.

import type { DirEntry, Platform } from '../platform/contract.js';
import { absoluteCommand } from './agents/common.js';
import { parseAgyUsage, parseCodexRateLimits, type AgentQuota } from './quota-parse.js';
import { field } from './untrusted.js';

export type FailureKind = 'auth' | 'network' | 'error';

/** An error carrying the failure kind the quota store uses to choose its status. */
export type QuotaFailure = Error & { kind: FailureKind };

const AGY_TIMEOUT_MS = 30_000;
const TAIL_TIMEOUT_MS = 10_000;
const MAX_CODEX_FILES = 3;

/**
 * Separate sign-in problems and connection failures from other errors; none of them is a quota limit.
 */
export function failureKind(text: unknown): FailureKind {
  const value = String(text ?? '');
  if (/\b(401|403)\b|unauthori[sz]ed|not logged in|log ?in|sign ?in|auth/i.test(value)) return 'auth';
  if (/ENOTFOUND|ECONNRE|ETIMEDOUT|EAI_AGAIN|network|offline|timed? ?out|connection/i.test(value)) return 'network';
  return 'error';
}

function isFailureKind(value: unknown): value is FailureKind {
  return value === 'auth' || value === 'network' || value === 'error';
}

function toFailure(error: unknown, kind: FailureKind): QuotaFailure {
  const base = error instanceof Error ? error : new Error(String(error));
  return Object.assign(base, { kind });
}

async function listDirsDesc(platform: Platform, dir: string, pattern: RegExp): Promise<string[]> {
  const entries: DirEntry[] = await platform.fs.list(dir);
  return entries
    .filter((e) => e.isDirectory && pattern.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
}

/**
 * Locate the newest Codex rollout session JSONL and parse its latest `rate_limits`.
 * Returns null when no local record has rate limits yet (not a failure).
 */
export async function fetchCodexQuota(
  platform: Platform,
  nowFn: () => number = Date.now,
): Promise<AgentQuota | null> {
  try {
    const home = await platform.fs.home();
    const base = `${home}/.codex/sessions`;
    const years = await listDirsDesc(platform, base, /^\d{4}$/);
    let inspected = 0;

    for (const year of years) {
      const months = await listDirsDesc(platform, `${base}/${year}`, /^\d{2}$/);
      for (const month of months) {
        const days = await listDirsDesc(platform, `${base}/${year}/${month}`, /^\d{2}$/);
        for (const day of days) {
          const dayDir = `${base}/${year}/${month}/${day}`;
          const entries: DirEntry[] = await platform.fs.list(dayDir);
          const files = entries
            .filter((e) => e.isFile && /^rollout-.*\.jsonl$/.test(e.name))
            .map((e) => e.name)
            .sort((a, b) => b.localeCompare(a));
          for (const file of files) {
            const abs = `${dayDir}/${file}`;
            const res = await platform.proc.run('/usr/bin/tail', ['-n', '400', abs], { timeout: TAIL_TIMEOUT_MS });
            if (res.code === 0 && res.stdout) {
              const parsed = parseCodexRateLimits(res.stdout, nowFn());
              if (parsed) return parsed;
            }
            inspected += 1;
            if (inspected >= MAX_CODEX_FILES) return null;
          }
        }
      }
    }
    return null;
  } catch (error: unknown) {
    // No sessions folder yet means "no data", not a failed sync.
    const code = field(error, 'code');
    const message = field(error, 'message');
    if (/ENOENT/.test(`${code ?? ''} ${message ?? ''}`)) return null;
    throw toFailure(error, failureKind(message));
  }
}

/**
 * Fetch Antigravity quota via `<home>/.local/bin/agy usage`.
 */
export async function fetchAgyQuota(
  platform: Platform,
  opts: { agyCommand?: string; now?: () => number } = {},
): Promise<AgentQuota | null> {
  try {
    const cmd = opts.agyCommand ?? `${await platform.fs.home()}/.local/bin/agy`;
    const res = await platform.proc.run(absoluteCommand(cmd), ['usage'], { timeout: AGY_TIMEOUT_MS });
    if (res.code !== 0) {
      throw toFailure(new Error(res.stderr || 'agy usage gagal.'), failureKind(res.stderr));
    }
    const parsed = parseAgyUsage(res.stdout, (opts.now ?? Date.now)());
    if (!parsed) throw toFailure(new Error('Keluaran agy usage kosong.'), 'error');
    return parsed;
  } catch (error: unknown) {
    const known = field(error, 'kind');
    const kind = isFailureKind(known) ? known : failureKind(field(error, 'message'));
    throw toFailure(error, kind);
  }
}
