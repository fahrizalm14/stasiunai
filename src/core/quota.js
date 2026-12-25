// Quota store: one source for sidebar, model picker, popover, and chat. Keeps the newest observation,
// persists snapshots (SQLite when attached, localStorage as a cache), and syncs at reset time with backoff.

import { fetchAgyQuota, fetchCodexQuota } from './quota-fetch.js';
import { fromClaudeLimit, isExhaustedStatus } from './quota-parse.js';
import { modelQuota, nextReset } from './quota-status.js';

export {
  agyGroupLabel, fromClaudeLimit, isExhaustedStatus, parseAgyUsage, parseCodexRateLimits, selectAgyGroup,
} from './quota-parse.js';
export { isAgentQuotaExhausted, modelQuota, quotaLevel, windowLabel } from './quota-status.js';

/** @typedef {import('../platform/contract.js').Platform} Platform */
/** @typedef {import('./quota-parse.js').AgentId} AgentId */
/** @typedef {import('./quota-parse.js').AgentQuota} AgentQuota */
/** @typedef {import('./quota-parse.js').QuotaWindow} QuotaWindow */
/** @typedef {import('./quota-parse.js').QuotaGroup} QuotaGroup */
/** @typedef {import('./quota-status.js').QuotaSnapshot} QuotaSnapshot */
/** @typedef {{ saveQuotaSnapshots: Function, listQuotaSnapshots: Function }} QuotaRepo */

const STORAGE_KEY = 'stasiunai:quota';
const AGY_POLL_MS = 5 * 60 * 1000;
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
const MAX_TIMER_MS = 2 ** 31 - 1;
const AGENTS = /** @type {const} */ (['claude', 'codex', 'agy']);

/** @param {AgentQuota|null} quota */
const observedAt = quota => (quota ? Date.parse(quota.updatedAt) || 0 : 0);

/** @param {any} storage */
function readPersisted(storage) {
  /** @type {Record<AgentId, AgentQuota|null>} */
  const empty = { claude: null, codex: null, agy: null };
  if (!storage) return empty;
  try {
    const parsed = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
    for (const agent of AGENTS) {
      const entry = parsed?.[agent];
      if (entry?.agent === agent && Array.isArray(entry.groups) && entry.groups.length &&
        entry.groups.every(group => typeof group?.label === 'string' && Array.isArray(group.windows)
          && group.windows.every(win => typeof win?.kind === 'string'))) empty[agent] = entry;
    }
  } catch { /* Ignore malformed or restricted storage. */ }
  return empty;
}

/** @param {any} storage @param {Record<AgentId, AgentQuota|null>} data */
function writePersisted(storage, data) {
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(data)); } catch { /* Best-effort cache. */ }
}

/** @param {AgentQuota} quota @returns {import('./store/quota-snapshots.js').QuotaSnapshotRow[]} */
export function snapshotRows(quota) {
  const observed = observedAt(quota);
  return quota.groups.flatMap(group => group.windows.map(win => ({
    provider: quota.agent, account: '', modelGroup: group.label, windowKind: win.kind,
    remaining: win.remaining, resetsAt: win.resetsAt, status: win.status,
    windowMinutes: win.windowMinutes ?? null, limitId: win.limitId ?? null,
    source: quota.source ?? quota.agent, observedAt: observed,
  })));
}

/** Rebuild per-provider quotas from stored rows. @param {any[]} rows */
export function quotasFromRows(rows) {
  /** @type {Record<string, AgentQuota>} */
  const result = {};
  for (const row of rows) {
    if (!AGENTS.includes(row.provider)) continue;
    /** @type {AgentQuota} */
    const quota = result[row.provider] ??= { agent: row.provider, groups: [], updatedAt: new Date(0).toISOString() };
    if (row.observedAt > observedAt(quota)) {
      quota.updatedAt = new Date(row.observedAt).toISOString();
      quota.source = row.source;
    }
    let group = quota.groups.find(item => item.label === row.modelGroup);
    if (!group) quota.groups.push(group = { label: row.modelGroup, windows: [] });
    group.windows.push({
      kind: row.windowKind, remaining: typeof row.remaining === 'number' ? row.remaining : null,
      resetsAt: row.resetsAt ?? null, status: row.status ?? null,
      ...(row.windowMinutes ? { windowMinutes: row.windowMinutes } : {}), ...(row.limitId ? { limitId: row.limitId } : {}),
    });
  }
  const order = { '5h': 0, week: 1 };
  for (const quota of Object.values(result)) {
    for (const group of quota.groups) group.windows.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9));
  }
  return result;
}

/** Claude events can name only some windows; keep the others from the previous observation. */
function mergeWindows(previous, next) {
  if (!previous || next.agent !== 'claude') return next;
  const kinds = new Set(next.groups[0].windows.map(win => win.kind));
  const kept = (previous.groups[0]?.windows ?? []).filter(win => !kinds.has(win.kind));
  return { ...next, groups: [{ ...next.groups[0], windows: [...next.groups[0].windows, ...kept] }] };
}

/**
 * @param {Platform | (() => Platform|null) | null} platformOrGetter
 * @param {{ storage?: Storage|null, now?: () => number, agyCommand?: string, pollMs?: number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [opts]
 */
export function createQuotaStore(platformOrGetter, opts = {}) {
  let storage = opts.storage;
  if (storage === undefined) {
    try { storage = globalThis.localStorage; } catch { storage = null; }
  }
  const nowFn = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? AGY_POLL_MS;
  const setTimer = opts.setTimer ?? setTimeout;
  const clearTimer = opts.clearTimer ?? clearTimeout;
  const getPlatform = typeof platformOrGetter === 'function' ? platformOrGetter : () => platformOrGetter;

  const data = readPersisted(storage);
  const loading = { claude: false, codex: false, agy: false };
  const exhausted = { claude: false, codex: false, agy: false };
  /** @type {Record<AgentId, string|null>} */
  const exhaustedUntil = { claude: null, codex: null, agy: null };
  let codexBlockedAt = 0;
  const stale = { claude: false, codex: false, agy: false };
  /** @type {Record<AgentId, ''|'network'|'auth'|'error'>} */
  const errors = { claude: '', codex: '', agy: '' };
  const failures = { claude: 0, codex: 0, agy: 0 };
  const retryAt = { claude: 0, codex: 0, agy: 0 };
  /** @type {Map<AgentId, Promise<AgentQuota|null>>} */
  const inFlight = new Map();
  const listeners = new Set();
  /** @type {QuotaRepo | null} */
  let repo = null;
  let pollTimer = null;
  let resetTimer = null;
  let started = false;

  /** @returns {QuotaSnapshot} */
  function getSnapshot() {
    return {
      data: { ...data }, loading: { ...loading }, exhausted: { ...exhausted },
      exhaustedUntil: { ...exhaustedUntil }, stale: { ...stale }, errors: { ...errors }, now: nowFn(),
    };
  }

  function notify() {
    const snap = getSnapshot();
    for (const cb of listeners) cb(snap);
    scheduleReset();
  }

  /**
   * Accept an observation only if it is not older than what we already have.
   * @param {AgentId} agent @param {AgentQuota & {observed?: any}} next
   */
  function accept(agent, next) {
    const current = data[agent];
    if (current && observedAt(next) < observedAt(current)) return false;
    // Re-reading the same local record without its own timestamp keeps the original observation time.
    if (current && !next.observed && agent !== 'claude'
      && JSON.stringify(current.groups) === JSON.stringify(next.groups)) {
      next = { ...next, updatedAt: current.updatedAt };
    }
    // A cached Codex rollout can predate the rejection that triggered this refresh.
    if (agent === 'codex' && exhausted.codex && observedAt(next) < codexBlockedAt) return false;
    const { observed: _observed, ...clean } = next;
    data[agent] = mergeWindows(current, clean);
    exhausted[agent] = false;
    exhaustedUntil[agent] = null;
    writePersisted(storage, data);
    void repo?.saveQuotaSnapshots(snapshotRows(data[agent])).catch(() => {});
    return true;
  }

  /** @param {any} event */
  function recordLimit(event) {
    const agent = event?.agent;
    if (!AGENTS.includes(agent)) return;
    if (agent === 'claude') {
      const parsed = fromClaudeLimit(event, nowFn());
      if (parsed && accept('claude', { ...parsed, source: 'rate_limit_event' })) {
        stale.claude = false;
        errors.claude = '';
        notify();
        return;
      }
    }
    if (isExhaustedStatus(event.status)) {
      if (agent === 'codex') codexBlockedAt = nowFn();
      exhausted[agent] = true;
      exhaustedUntil[agent] = event.resetsAt ?? null;
      notify();
    }
  }

  /**
   * Sync one provider. Automatic syncs respect the failure backoff; a user refresh passes force.
   * @param {AgentId} agent @param {{force?: boolean}} [options]
   */
  function refresh(agent, { force = false } = {}) {
    if (agent !== 'codex' && agent !== 'agy') return Promise.resolve(data[agent] ?? null);
    if (inFlight.has(agent)) return /** @type {Promise<AgentQuota|null>} */ (inFlight.get(agent));
    const platform = getPlatform();
    if (!platform || (!force && nowFn() < retryAt[agent])) return Promise.resolve(data[agent]);
    loading[agent] = true;
    notify();
    const task = (async () => {
      try {
        const result = agent === 'codex'
          ? await fetchCodexQuota(platform, nowFn)
          : await fetchAgyQuota(platform, { agyCommand: opts.agyCommand, now: nowFn });
        failures[agent] = 0;
        retryAt[agent] = 0;
        errors[agent] = '';
        stale[agent] = false;
        if (result) accept(agent, { ...result, source: agent === 'codex' ? 'rollout' : 'agy-usage' });
        return data[agent];
      } catch (error) {
        // Keep the last data; mark it as such and wait before the next automatic attempt.
        errors[agent] = error?.kind ?? 'error';
        stale[agent] = Boolean(data[agent]);
        retryAt[agent] = nowFn() + BACKOFF_MS[Math.min(failures[agent], BACKOFF_MS.length - 1)];
        failures[agent] += 1;
        return data[agent];
      } finally {
        loading[agent] = false;
        inFlight.delete(agent);
        notify();
      }
    })();
    inFlight.set(agent, task);
    return task;
  }

  function refreshAll({ force = false } = {}) {
    return Promise.all([refresh('codex', { force }), refresh('agy', { force })]);
  }

  /** At the earliest reset, relabel as awaiting and run one sync per provider that supports it. */
  function scheduleReset() {
    if (!started) return;
    if (resetTimer !== null) clearTimer(resetTimer);
    resetTimer = null;
    const now = nowFn();
    const snap = { data, exhaustedUntil };
    const times = AGENTS.map(agent => nextReset(/** @type {any} */ (snap), agent, now)).filter(Boolean);
    if (!times.length) return;
    const due = Math.min(...times);
    resetTimer = setTimer(() => {
      resetTimer = null;
      const fired = nowFn();
      for (const agent of AGENTS) {
        const reset = nextReset(/** @type {any} */ ({ data, exhaustedUntil }), agent, due - 1);
        if (reset !== null && reset <= fired) void refresh(agent, { force: true });
      }
      notify();
    }, Math.min(MAX_TIMER_MS, Math.max(0, due - now) + 1_000));
    resetTimer?.unref?.();
  }

  /** Load stored snapshots and keep saving there. @param {QuotaRepo | null} next */
  async function attachRepo(next) {
    repo = next;
    if (!repo) return;
    try {
      const stored = quotasFromRows(await repo.listQuotaSnapshots());
      let changed = false;
      for (const agent of AGENTS) {
        const quota = stored[agent];
        if (quota && observedAt(quota) > observedAt(data[agent])) {
          data[agent] = quota;
          changed = true;
        } else if (data[agent]) {
          void repo.saveQuotaSnapshots(snapshotRows(data[agent])).catch(() => {});
        }
      }
      if (changed) {
        writePersisted(storage, data);
        notify();
      }
    } catch { /* The localStorage cache still works. */ }
  }

  function start() {
    started = true;
    void refreshAll();
    scheduleReset();
    if (pollTimer !== null) return;
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return;
      void refresh('agy');
    }, pollMs);
    pollTimer?.unref?.();
  }

  function stop() {
    started = false;
    if (pollTimer !== null) clearInterval(pollTimer);
    if (resetTimer !== null) clearTimer(resetTimer);
    pollTimer = resetTimer = null;
  }

  return {
    getSnapshot,
    /** @param {(snapshot: QuotaSnapshot) => void} cb */
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    recordLimit, refresh, refreshAll, attachRepo, start, stop,
    /** @param {AgentId} agent @param {string} [modelId] */
    status: (agent, modelId = '') => modelQuota(getSnapshot(), agent, modelId),
  };
}
