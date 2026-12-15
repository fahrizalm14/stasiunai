// Quota parsing, platform fetching, persistence, and non-overlapping refresh store.

import { absoluteCommand } from './agents/common.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {'claude'|'codex'|'agy'} AgentId */
/**
 * @typedef {{
 *   kind: '5h'|'week',
 *   remaining: number|null,
 *   resetsAt: string|null,
 *   status: string|null,
 * }} QuotaWindow
 * @typedef {{ label: string, windows: QuotaWindow[] }} QuotaGroup
 * @typedef {{ agent: AgentId, groups: QuotaGroup[], updatedAt: string }} AgentQuota
 * @typedef {{
 *   data: Record<AgentId, AgentQuota|null>,
 *   loading: Record<AgentId, boolean>,
 *   exhausted: Record<AgentId, boolean>,
 * }} QuotaSnapshot
 */

const STORAGE_KEY = 'stasiunai:quota';
const AGY_POLL_MS = 5 * 60 * 1000;
const AGY_TIMEOUT_MS = 30_000;
const TAIL_TIMEOUT_MS = 10_000;
const MAX_CODEX_FILES = 3;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

/** @param {number} value */
function clamp01(value) {
  return Math.round(Math.max(0, Math.min(1, value)) * 10_000) / 10_000;
}

/** @param {unknown} value */
function toIso(value) {
  if (value == null || value === '') return null;
  const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
  const ms = typeof numeric === 'number' && Number.isFinite(numeric)
    ? (numeric > 1e12 ? numeric : numeric * 1000)
    : typeof value === 'string' ? Date.parse(value.trim()) : NaN;
  if (!Number.isFinite(ms)) return null;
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
    for (const [key, kind] of /** @type {const} */ ([['primary', '5h'], ['secondary', 'week']])) {
      const entry = rl[key];
      if (!entry || typeof entry !== 'object') continue;
      const used = Number(entry.used_percent);
      const remaining = Number.isFinite(used) ? clamp01(1 - used / 100) : null;
      const resetsAt = toIso(entry.resets_at ?? entry.resetsAt);
      if (remaining === null && resetsAt === null) continue;
      windows.push({
        kind,
        remaining,
        resetsAt,
        status: normalizeStatus(entry.status, remaining),
      });
    }
    if (windows.length) {
      return {
        agent: 'codex',
        groups: [{ label: 'Codex', windows: sortWindows(windows) }],
        updatedAt: new Date(now).toISOString(),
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
    for (const [key, kind] of /** @type {const} */ ([['five_hour', '5h'], ['seven_day', 'week']])) {
      const entry = event.windows[key];
      if (!entry || typeof entry !== 'object') continue;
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
  if (quota.groups.length === 1) return quota.groups[0];
  const wantClaudeGpt = /claude|gpt/i.test(modelId || '');
  const found = quota.groups.find((g) => (wantClaudeGpt ? /claude|gpt/i.test(g.label) : /gemini/i.test(g.label)));
  return found ?? quota.groups[0];
}

const AGENT_LABELS = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };

/**
 * Compact 5-hour level for one agent (sidebar meter): remaining 0..1, tone, and a tooltip.
 * @param {QuotaSnapshot|null|undefined} snapshot
 * @param {AgentId} agentId
 * @param {string} [modelId]
 * @returns {{ remaining: number|null, tone: 'normal'|'warning'|'danger', title: string }|null}
 */
export function quotaLevel(snapshot, agentId, modelId = '') {
  const quota = snapshot?.data?.[agentId];
  const group = agentId === 'agy' ? selectAgyGroup(quota, modelId) : quota?.groups?.[0];
  const win = group?.windows?.find((w) => w.kind === '5h') ?? group?.windows?.[0];
  if (!win || typeof win.remaining !== 'number') return null;
  const exhausted = isExhaustedStatus(win.status) || win.remaining <= 0;
  const tone = exhausted ? 'danger' : win.remaining < 0.2 ? 'warning' : 'normal';
  const scope = agentId === 'agy' && group?.label ? ` ${group.label}` : '';
  return {
    remaining: win.remaining,
    tone,
    title: `${AGENT_LABELS[agentId] || agentId}${scope} · sisa ${Math.round(win.remaining * 100)}% (5 jam)`,
  };
}

/**
 * Determine whether an agent (or specific Antigravity model group) is quota-exhausted.
 * @param {QuotaSnapshot|null|undefined} snapshot
 * @param {AgentId} agentId
 * @param {string} [modelId]
 * @returns {boolean}
 */
export function isAgentQuotaExhausted(snapshot, agentId, modelId = '') {
  if (!snapshot) return false;
  if (snapshot.exhausted?.[agentId]) return true;
  const quota = snapshot.data?.[agentId];
  if (!quota?.groups?.length) return false;
  const group = agentId === 'agy' ? selectAgyGroup(quota, modelId) : quota.groups[0];
  if (!group) return false;
  return group.windows.some((w) => isExhaustedStatus(w.status) || (w.remaining !== null && w.remaining <= 0));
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
 * @param {Platform} platform
 * @param {() => number} [nowFn]
 * @returns {Promise<AgentQuota|null>}
 */
async function fetchCodexQuota(platform, nowFn = Date.now) {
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
  } catch {
    return null;
  }
}

/**
 * Fetch Antigravity quota via `<home>/.local/bin/agy usage`.
 * @param {Platform} platform
 * @param {{ agyCommand?: string, now?: () => number }} [opts]
 * @returns {Promise<AgentQuota|null>}
 */
async function fetchAgyQuota(platform, opts = {}) {
  try {
    const cmd = opts.agyCommand ?? `${await platform.fs.home()}/.local/bin/agy`;
    const res = await platform.proc.run(absoluteCommand(cmd), ['usage'], { timeout: AGY_TIMEOUT_MS });
    if (res.code !== 0) return null;
    return parseAgyUsage(res.stdout, (opts.now ?? Date.now)());
  } catch {
    return null;
  }
}

/** @param {any} storage */
function readPersisted(storage) {
  /** @type {Record<AgentId, AgentQuota|null>} */
  const empty = { claude: null, codex: null, agy: null };
  if (!storage) return empty;
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;
    for (const agent of /** @type {const} */ (['claude', 'codex', 'agy'])) {
      const entry = parsed[agent];
      if (entry && entry.agent === agent && Array.isArray(entry.groups)) {
        empty[agent] = entry;
      }
    }
  } catch {
    // Ignore malformed or restricted storage.
  }
  return empty;
}

/** @param {any} storage @param {Record<AgentId, AgentQuota|null>} data */
function writePersisted(storage, data) {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage quota or restricted-frame errors.
  }
}

/**
 * Create a quota store with localStorage persistence, non-overlapping refreshes,
 * live `limit` event ingestion, and visibility-aware Antigravity polling.
 * @param {Platform | (() => Platform|null) | null} platformOrGetter
 * @param {{ storage?: Storage|null, now?: () => number, agyCommand?: string, pollMs?: number }} [opts]
 */
export function createQuotaStore(platformOrGetter, opts = {}) {
  const storage = opts.storage !== undefined ? opts.storage : (globalThis.localStorage ?? null);
  const nowFn = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? AGY_POLL_MS;
  const getPlatform = typeof platformOrGetter === 'function'
    ? platformOrGetter
    : () => platformOrGetter;

  /** @type {Record<AgentId, AgentQuota|null>} */
  const data = readPersisted(storage);
  /** @type {Record<AgentId, boolean>} */
  const loading = { claude: false, codex: false, agy: false };
  /** @type {Record<AgentId, boolean>} */
  const exhausted = { claude: false, codex: false, agy: false };
  /** @type {Map<AgentId, Promise<AgentQuota|null>>} */
  const inFlight = new Map();
  /** @type {Set<(snapshot: QuotaSnapshot) => void>} */
  const listeners = new Set();
  /** @type {ReturnType<typeof setInterval>|null} */
  let pollTimer = null;

  /** @returns {QuotaSnapshot} */
  function getSnapshot() {
    return {
      data: { ...data },
      loading: { ...loading },
      exhausted: { ...exhausted },
    };
  }

  function notify() {
    const snap = getSnapshot();
    for (const cb of listeners) cb(snap);
  }

  /** @param {(snapshot: QuotaSnapshot) => void} cb */
  function onChange(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  /** @param {any} event */
  function recordLimit(event) {
    if (!event || typeof event !== 'object') return;
    const agent = event.agent;
    if (agent !== 'claude' && agent !== 'codex' && agent !== 'agy') return;

    const statusExhausted = isExhaustedStatus(event.status);
    if (agent === 'claude') {
      const parsed = fromClaudeLimit(event, nowFn());
      if (parsed) {
        data.claude = parsed;
        exhausted.claude = statusExhausted || parsed.groups.some(
          (g) => g.windows.some((w) => isExhaustedStatus(w.status) || (w.remaining !== null && w.remaining <= 0)),
        );
        writePersisted(storage, data);
        notify();
        return;
      }
    }

    if (statusExhausted) {
      exhausted[agent] = true;
      notify();
    }
  }

  /**
   * Refresh quota for a single agent without overlapping in-flight requests.
   * @param {AgentId} agent
   * @returns {Promise<AgentQuota|null>}
   */
  function refresh(agent) {
    if (agent === 'claude') return Promise.resolve(data.claude);
    if (agent !== 'codex' && agent !== 'agy') return Promise.resolve(null);
    if (inFlight.has(agent)) return /** @type {Promise<AgentQuota|null>} */ (inFlight.get(agent));

    const platform = getPlatform();
    if (!platform) return Promise.resolve(data[agent]);

    loading[agent] = true;
    notify();

    const task = (async () => {
      try {
        const result = agent === 'codex'
          ? await fetchCodexQuota(platform, nowFn)
          : await fetchAgyQuota(platform, { agyCommand: opts.agyCommand, now: nowFn });
        data[agent] = result;
        if (result) {
          exhausted[agent] = result.groups.every(
            (g) => g.windows.some((w) => isExhaustedStatus(w.status) || (w.remaining !== null && w.remaining <= 0)),
          );
        }
        writePersisted(storage, data);
        return result;
      } catch {
        data[agent] = null;
        writePersisted(storage, data);
        return null;
      } finally {
        loading[agent] = false;
        inFlight.delete(agent);
        notify();
      }
    })();

    inFlight.set(agent, task);
    return task;
  }

  function refreshAll() {
    return Promise.all([refresh('codex'), refresh('agy')]);
  }

  function start() {
    void refreshAll();
    if (pollTimer !== null) return;
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') {
        return;
      }
      void refresh('agy');
    }, pollMs);
    if (typeof pollTimer === 'object' && typeof pollTimer?.unref === 'function') {
      pollTimer.unref();
    }
  }

  function stop() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    getSnapshot,
    onChange,
    recordLimit,
    refresh,
    refreshAll,
    start,
    stop,
  };
}
