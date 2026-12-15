// Read quota from the local CLIs: Codex rollout transcripts and `agy usage`. No credential files are opened.

import { absoluteCommand } from './agents/common.js';
import { parseAgyUsage, parseCodexRateLimits } from './quota-parse.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {import('./quota-parse.js').AgentQuota} AgentQuota */

const AGY_TIMEOUT_MS = 30_000;
const TAIL_TIMEOUT_MS = 10_000;
const MAX_CODEX_FILES = 3;

/**
 * Separate sign-in problems and connection failures from other errors; none of them is a quota limit.
 * @param {unknown} text
 * @returns {'auth'|'network'|'error'}
 */
export function failureKind(text) {
  const value = String(text ?? '');
  if (/\b(401|403)\b|unauthori[sz]ed|not logged in|log ?in|sign ?in|auth/i.test(value)) return 'auth';
  if (/ENOTFOUND|ECONNRE|ETIMEDOUT|EAI_AGAIN|network|offline|timed? ?out|connection/i.test(value)) return 'network';
  return 'error';
}

/** @param {Platform} platform @param {string} dir @param {RegExp} pattern */
async function listDirsDesc(platform, dir, pattern) {
  const entries = await platform.fs.list(dir);
  return entries
    .filter((e) => e.isDirectory && pattern.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
}

/**
 * Locate the newest Codex rollout session JSONL and parse its latest `rate_limits`.
 * Returns null when no local record has rate limits yet (not a failure).
 * @param {Platform} platform
 * @param {() => number} [nowFn]
 * @returns {Promise<AgentQuota|null>}
 */
export async function fetchCodexQuota(platform, nowFn = Date.now) {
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
          const entries = await platform.fs.list(dayDir);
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
  } catch (error) {
    // No sessions folder yet means "no data", not a failed sync.
    if (/ENOENT/.test(`${error?.code ?? ''} ${error?.message ?? ''}`)) return null;
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { kind: failureKind(error?.message) });
  }
}

/**
 * Fetch Antigravity quota via `<home>/.local/bin/agy usage`.
 * @param {Platform} platform
 * @param {{ agyCommand?: string, now?: () => number }} [opts]
 * @returns {Promise<AgentQuota|null>}
 */
export async function fetchAgyQuota(platform, opts = {}) {
  try {
    const cmd = opts.agyCommand ?? `${await platform.fs.home()}/.local/bin/agy`;
    const res = await platform.proc.run(absoluteCommand(cmd), ['usage'], { timeout: AGY_TIMEOUT_MS });
    if (res.code !== 0) throw Object.assign(new Error(res.stderr || 'agy usage gagal.'), { kind: failureKind(res.stderr) });
    const parsed = parseAgyUsage(res.stdout, (opts.now ?? Date.now)());
    if (!parsed) throw Object.assign(new Error('Keluaran agy usage kosong.'), { kind: 'error' });
    return parsed;
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
      kind: error?.kind ?? failureKind(error?.message),
    });
  }
}
