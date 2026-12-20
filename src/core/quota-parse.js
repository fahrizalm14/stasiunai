// Quota parsers for the three CLIs and shared window helpers (no platform access).

/** @typedef {'claude'|'codex'|'agy'} AgentId */
/**
 * @typedef {{
 *   kind: string,
 *   remaining: number|null,
 *   resetsAt: string|null,
 *   status: string|null,
 *   windowMinutes?: number,
 *   limitId?: string,
 * }} QuotaWindow `kind` is '5h', 'week', or a provider window name.
 * @typedef {{ label: string, windows: QuotaWindow[] }} QuotaGroup
 * @typedef {{ agent: AgentId, groups: QuotaGroup[], updatedAt: string, source?: string }} AgentQuota
 *   `updatedAt` is when the source observed the data, not when StasiunAI read it.
 */

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

/** @param {number} value */
function clamp01(value) {
  return Math.round(Math.max(0, Math.min(1, value)) * 10_000) / 10_000;
}

/** @param {unknown} value */
export function toIso(value) {
  if (value == null || value === '') return null;
  const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
  const ms = typeof numeric === 'number' && Number.isFinite(numeric)
    ? (numeric > 1e12 ? numeric : numeric * 1000)
    : typeof value === 'string' ? Date.parse(value.trim()) : NaN;
  if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms).getTime())) return null;
  return new Date(ms).toISOString();
}

/** @param {unknown} status */
export function isExhaustedStatus(status) {
  const norm = typeof status === 'string' ? status.toLowerCase() : '';
  return norm === 'rejected' || norm === 'blocked';
}

/**
 * @param {unknown} rawStatus
 * @param {number|null} remaining
 */
function normalizeStatus(rawStatus, remaining) {
  if (typeof rawStatus === 'string' && rawStatus.trim()) {
    return rawStatus.trim().toLowerCase();
  }
  if (remaining !== null && remaining <= 0) return 'blocked';
  return 'allowed';
}

/** @param {QuotaWindow[]} windows */
function sortWindows(windows) {
  const order = { '5h': 0, week: 1 };
  // Unknown provider windows keep their order after the two common ones.
  return [...windows].sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
}

/**
 * Parse `agy usage` TAB-separated output where percentages represent remaining quota.
 * @param {string} text
 * @param {number} [now=Date.now()]
 * @returns {AgentQuota|null}
 */
export function parseAgyUsage(text, now = Date.now()) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const cleaned = text.replace(ANSI_RE, '');
  /** @type {Map<string, Map<'5h'|'week', QuotaWindow>>} */
  const groupMap = new Map();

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
      windows = new Map();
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
  const rank = { Gemini: 0, 'Claude & GPT': 1 };
  const groups = [...groupMap.entries()]
    .sort(([a], [b]) => (rank[a] ?? 9) - (rank[b] ?? 9))
    .map(([label, windows]) => ({ label, windows: sortWindows([...windows.values()]) }));

  return { agent: 'agy', groups, updatedAt: new Date(now).toISOString() };
}

/** @param {unknown} obj @param {number} [depth=0] */
function findRateLimits(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 4) return null;
  const rec = /** @type {Record<string, any>} */ (obj);
  if (rec.rate_limits && typeof rec.rate_limits === 'object' && !Array.isArray(rec.rate_limits)) {
    const rl = rec.rate_limits;
    if (rl.primary || rl.secondary) return rl;
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const found = findRateLimits(val, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** @param {number} minutes @param {string} key */
function codexWindowKind(minutes, key) {
  if (minutes === 300) return '5h';
  if (minutes === 10_080) return 'week';
  if (Number.isFinite(minutes) && minutes > 0) return `${minutes}m`;
  return key === 'primary' ? '5h' : 'week';
}

/**
 * Parse the tail of a Codex rollout JSONL file and extract the latest `rate_limits` entry.
 * `used_percent` is percent used and converted to remaining (0..1).
 * @param {string} jsonlTail
 * @param {number} [now=Date.now()]
 * @returns {AgentQuota|null}
 */
export function parseCodexRateLimits(jsonlTail, now = Date.now()) {
  if (typeof jsonlTail !== 'string' || !jsonlTail.trim()) return null;
  const lines = jsonlTail.split(/\r?\n/);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('rate_limits')) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const rl = findRateLimits(parsed);
    if (!rl) continue;

    /** @type {QuotaWindow[]} */
    const windows = [];
    for (const key of ['primary', 'secondary']) {
      const entry = rl[key];
      if (!entry || typeof entry !== 'object') continue;
      const used = entry.used_percent == null || entry.used_percent === '' ? NaN : Number(entry.used_percent);
      const remaining = Number.isFinite(used) ? clamp01(1 - used / 100) : null;
      const resetsAt = toIso(entry.resets_at ?? entry.resetsAt);
      if (remaining === null && resetsAt === null) continue;
      const minutes = Number(entry.window_minutes);
      windows.push({
        kind: codexWindowKind(minutes, key),
        remaining,
        resetsAt,
        status: normalizeStatus(entry.status, remaining),
        ...(Number.isFinite(minutes) && minutes > 0 ? { windowMinutes: minutes } : {}),
        ...(typeof rl.limit_id === 'string' && rl.limit_id ? { limitId: rl.limit_id } : {}),
      });
    }
    if (windows.length) {
      // The record's own timestamp is the observation time; re-reading it must not look newer.
      const observed = toIso(parsed.timestamp ?? parsed.payload?.timestamp);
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
 * @param {any} event
 * @param {number} [now=Date.now()]
 * @returns {AgentQuota|null}
 */
export function fromClaudeLimit(event, now = Date.now()) {
  if (!event || typeof event !== 'object') return null;
  /** @type {QuotaWindow[]} */
  const windows = [];

  if (event.windows && typeof event.windows === 'object') {
    for (const [key, entry] of Object.entries(event.windows)) {
      if (!entry || typeof entry !== 'object') continue;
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
    const rawStatus = typeof event.status === 'string' && event.status.trim() ? event.status.trim().toLowerCase() : null;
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
 * @param {AgentQuota|null} quota
 * @param {string} [modelId]
 * @returns {QuotaGroup|null}
 */
export function selectAgyGroup(quota, modelId = '') {
  if (!quota?.groups?.length) return null;
  const wanted = agyGroupLabel(modelId);
  // Without a valid model-to-group mapping the quota is unknown, never another group's numbers.
  return wanted ? quota.groups.find(group => group.label === wanted) ?? null : null;
}

/** Antigravity quota group for a model id: Gemini models, or Claude/GPT models billed to Antigravity. */
export function agyGroupLabel(modelId = '') {
  if (/gemini/i.test(modelId)) return 'Gemini';
  if (/claude|gpt/i.test(modelId)) return 'Claude & GPT';
  return null;
}
