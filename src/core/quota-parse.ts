// Quota parsers for the three CLIs and shared window helpers (no platform access).

import { field, isRecord, str, type Loose } from './untrusted.js';

export type AgentId = 'claude' | 'codex' | 'agy';

/** `kind` is '5h', 'week', or a provider window name. */
export interface QuotaWindow {
  kind: string;
  /** Fraction of quota left (0..1), or null when unknown. */
  remaining: number | null;
  resetsAt: string | null;
  status: string | null;
  windowMinutes?: number;
  limitId?: string;
}

export interface QuotaGroup {
  label: string;
  windows: QuotaWindow[];
}

/** `updatedAt` is when the source observed the data, not when StasiunAI read it. */
export interface AgentQuota {
  agent: AgentId;
  groups: QuotaGroup[];
  updatedAt: string;
  source?: string;
  /** True when the source record carries its own timestamp. */
  observed?: boolean;
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const UNKNOWN_WINDOW_RANK = 9;
const WINDOW_RANK = new Map<string, number>([['5h', 0], ['week', 1]]);
const GROUP_RANK = new Map<string, number>([['Gemini', 0], ['Claude & GPT', 1]]);

function clamp01(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 10_000) / 10_000;
}

/** Convert a seconds, milliseconds, or date-string value to ISO text, or null when it is not a valid time. */
export function toIso(value: unknown): string | null {
  if (value == null || value === '') return null;
  const numeric: unknown = typeof value === 'string' && value.trim() ? Number(value) : value;
  const ms = typeof numeric === 'number' && Number.isFinite(numeric)
    ? (numeric > 1e12 ? numeric : numeric * 1000)
    : typeof value === 'string' ? Date.parse(value.trim()) : NaN;
  if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms).getTime())) return null;
  return new Date(ms).toISOString();
}

export function isExhaustedStatus(status: unknown): boolean {
  const norm = typeof status === 'string' ? status.toLowerCase() : '';
  return norm === 'rejected' || norm === 'blocked';
}

function normalizeStatus(rawStatus: unknown, remaining: number | null): string {
  if (typeof rawStatus === 'string' && rawStatus.trim()) {
    return rawStatus.trim().toLowerCase();
  }
  if (remaining !== null && remaining <= 0) return 'blocked';
  return 'allowed';
}

/** Common windows first; unknown provider windows keep their order after them. */
export function sortWindows(windows: QuotaWindow[]): QuotaWindow[] {
  const rank = (kind: string) => WINDOW_RANK.get(kind) ?? UNKNOWN_WINDOW_RANK;
  return [...windows].sort((a, b) => rank(a.kind) - rank(b.kind));
}

/**
 * Parse `agy usage` TAB-separated output where percentages represent remaining quota.
 */
export function parseAgyUsage(text: unknown, now = Date.now()): AgentQuota | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const cleaned = text.replace(ANSI_RE, '');
  const groupMap = new Map<string, Map<'5h' | 'week', QuotaWindow>>();

  for (const line of cleaned.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    if (cols.length < 3) continue;

    const rawGroup = cols[0].trim();
    const rawKind = cols[1].trim();
    const rawPct = cols[2].trim();
    const rawReset = (cols[3] ?? '').trim();
    if (!rawGroup || !rawKind || !rawPct) continue;

    const kind = /five\s*hour|5\s*h/i.test(rawKind) ? '5h'
      : /week/i.test(rawKind) ? 'week' : null;
    if (!kind) continue;

    const pctMatch = rawPct.match(/^(\d+(?:\.\d+)?)%$/);
    if (!pctMatch) continue;
    const remaining = clamp01(Number(pctMatch[1]) / 100);
    const label = /gemini/i.test(rawGroup) ? 'Gemini'
      : /claude|gpt/i.test(rawGroup) ? 'Claude & GPT' : rawGroup;

    let windows = groupMap.get(label);
    if (!windows) {
      windows = new Map<'5h' | 'week', QuotaWindow>();
      groupMap.set(label, windows);
    }
    windows.set(kind, {
      kind,
      remaining,
      resetsAt: toIso(rawReset),
      status: normalizeStatus(null, remaining),
    });
  }

  if (!groupMap.size) return null;
  const groups: QuotaGroup[] = [...groupMap.entries()]
    .sort(([a], [b]) => (GROUP_RANK.get(a) ?? 9) - (GROUP_RANK.get(b) ?? 9))
    .map(([label, windows]) => ({ label, windows: sortWindows([...windows.values()]) }));

  return { agent: 'agy', groups, updatedAt: new Date(now).toISOString() };
}

/** Find the first `rate_limits` object with a primary or secondary window, searching nested objects. */
function findRateLimits(obj: unknown, depth = 0): Loose | null {
  if (!isRecord(obj) || depth > 4) return null;
  const limits = obj.rate_limits;
  if (isRecord(limits) && (limits.primary || limits.secondary)) return limits;
  for (const val of Object.values(obj)) {
    const found = findRateLimits(val, depth + 1);
    if (found) return found;
  }
  return null;
}

function codexWindowKind(minutes: number, key: string): string {
  if (minutes === 300) return '5h';
  if (minutes === 10_080) return 'week';
  if (Number.isFinite(minutes) && minutes > 0) return `${minutes}m`;
  return key === 'primary' ? '5h' : 'week';
}

/**
 * Parse the tail of a Codex rollout JSONL file and extract the latest `rate_limits` entry.
 * `used_percent` is percent used and converted to remaining (0..1).
 */
export function parseCodexRateLimits(jsonlTail: unknown, now = Date.now()): AgentQuota | null {
  if (typeof jsonlTail !== 'string' || !jsonlTail.trim()) return null;
  const lines = jsonlTail.split(/\r?\n/);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('rate_limits')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const rl = findRateLimits(parsed);
    if (!rl) continue;

    const windows: QuotaWindow[] = [];
    for (const key of ['primary', 'secondary']) {
      const entry = rl[key];
      if (!isRecord(entry)) continue;
      const usedPercent = entry.used_percent;
      const used = usedPercent == null || usedPercent === '' ? NaN : Number(usedPercent);
      const remaining = Number.isFinite(used) ? clamp01(1 - used / 100) : null;
      const resetsAt = toIso(entry.resets_at ?? entry.resetsAt);
      if (remaining === null && resetsAt === null) continue;
      const minutes = Number(entry.window_minutes);
      const limitId = str(rl.limit_id);
      windows.push({
        kind: codexWindowKind(minutes, key),
        remaining,
        resetsAt,
        status: normalizeStatus(entry.status, remaining),
        ...(Number.isFinite(minutes) && minutes > 0 ? { windowMinutes: minutes } : {}),
        ...(limitId ? { limitId } : {}),
      });
    }
    if (windows.length) {
      // The record's own timestamp is the observation time; re-reading it must not look newer.
      const observed = toIso(field(parsed, 'timestamp') ?? field(field(parsed, 'payload'), 'timestamp'));
      return {
        agent: 'codex',
        groups: [{ label: 'Codex', windows: sortWindows(windows) }],
        updatedAt: observed ?? new Date(now).toISOString(),
        ...(observed ? { observed: true } : {}),
      };
    }
  }
  return null;
}

/**
 * Convert a Claude Code `limit` agent event into the unified quota structure.
 * `utilization` is fraction used (0..1) and converted to remaining (1 - utilization).
 */
export function fromClaudeLimit(event: unknown, now = Date.now()): AgentQuota | null {
  if (!isRecord(event)) return null;
  const windows: QuotaWindow[] = [];

  const windowMap = event.windows;
  if (windowMap && typeof windowMap === 'object') {
    const entries: [string, unknown][] = Object.entries(windowMap);
    for (const [key, entry] of entries) {
      if (!isRecord(entry)) continue;
      const kind = key === 'five_hour' ? '5h' : key === 'seven_day' ? 'week' : key;
      const util = entry.utilization;
      const remaining = typeof util === 'number' && Number.isFinite(util) ? clamp01(1 - util) : null;
      const resetsAt = toIso(entry.resetsAt ?? entry.resets_at);
      const status = normalizeStatus(entry.status, remaining);
      windows.push({ kind, remaining, resetsAt, status });
    }
  }

  if (!windows.length) {
    const util = event.utilization;
    const remaining = typeof util === 'number' && Number.isFinite(util) ? clamp01(1 - util) : null;
    const resetsAt = toIso(event.resetsAt ?? event.resets_at);
    const rawStatus = str(event.status).trim().toLowerCase() || null;
    if (remaining === null && resetsAt === null && rawStatus === null) return null;
    windows.push({
      kind: '5h',
      remaining,
      resetsAt,
      status: normalizeStatus(rawStatus, remaining),
    });
  }

  return {
    agent: 'claude',
    groups: [{ label: 'Claude', windows: sortWindows(windows) }],
    updatedAt: new Date(now).toISOString(),
  };
}

/**
 * Select the matching quota group for Antigravity based on model ID.
 */
export function selectAgyGroup(quota: AgentQuota | null, modelId = ''): QuotaGroup | null {
  if (!quota || !quota.groups.length) return null;
  const wanted = agyGroupLabel(modelId);
  // Without a valid model-to-group mapping the quota is unknown, never another group's numbers.
  return wanted ? quota.groups.find(group => group.label === wanted) ?? null : null;
}

/** Antigravity quota group for a model id: Gemini models, or Claude/GPT models billed to Antigravity. */
export function agyGroupLabel(modelId = ''): string | null {
  if (/gemini/i.test(modelId)) return 'Gemini';
  if (/claude|gpt/i.test(modelId)) return 'Claude & GPT';
  return null;
}
