import { t } from './i18n/index.js';
// Quota availability per model: which window blocks it, when it resets, and what the indicator shows.

import { isExhaustedStatus, selectAgyGroup } from './quota-parse.js';

/** @typedef {import('./quota-parse.js').AgentId} AgentId */
/** @typedef {import('./quota-parse.js').QuotaWindow} QuotaWindow */
/** @typedef {import('./quota-parse.js').QuotaGroup} QuotaGroup */
/**
 * @typedef {{
 *   data: Record<AgentId, import('./quota-parse.js').AgentQuota|null>,
 *   loading: Record<AgentId, boolean>,
 *   exhausted: Record<AgentId, boolean>,
 *   exhaustedUntil?: Record<AgentId, string|null>,
 *   stale?: Record<AgentId, boolean>,
 *   errors?: Record<AgentId, ''|'network'|'auth'|'error'>,
 *   now?: number,
 * }} QuotaSnapshot
 * @typedef {'available'|'blocked'|'awaiting'|'unknown'} Availability
 * @typedef {{ state: Availability, group: QuotaGroup|null, window: QuotaWindow|null,
 *   blocking: QuotaWindow[], resetsAt: string|null }} ModelQuota
 */

export const AGENT_LABELS = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };

/** @param {string} kind */
export function windowLabel(kind) {
  if (kind === '5h') return t('quota.hours', { count: 5 });
  if (kind === 'week') return t('quota.weekly');
  const minutes = /^(\d+)m$/.exec(kind)?.[1];
  if (minutes) return Number(minutes) % 1440 === 0 ? t('quota.days', { count: Number(minutes) / 1440 })
    : t('quota.hours', { count: Math.round(Number(minutes) / 60) });
  return kind.replace(/_/g, ' ');
}

/** @param {QuotaWindow} win */
export function isWindowExhausted(win) {
  return isExhaustedStatus(win.status) || (win.remaining !== null && win.remaining <= 0);
}

/** @param {string|null} iso */
const ms = iso => (iso ? Date.parse(iso) : NaN);

/**
 * Quota group that applies to a model, or null when the mapping is unknown.
 * @param {QuotaSnapshot|null|undefined} snapshot @param {AgentId} agent @param {string} [modelId]
 */
export function quotaGroup(snapshot, agent, modelId = '') {
  const quota = snapshot?.data?.[agent];
  if (!quota?.groups?.length) return null;
  return agent === 'agy' ? selectAgyGroup(quota, modelId) : quota.groups[0];
}

/**
 * Decide whether a model can run now. A reset that passed without a newer observation is
 * "awaiting": the old block no longer applies, but nothing confirms the model is free yet.
 * @param {QuotaSnapshot|null|undefined} snapshot @param {AgentId} agent @param {string} [modelId]
 * @param {number} [now]
 * @returns {ModelQuota}
 */
export function modelQuota(snapshot, agent, modelId = '', now = snapshot?.now ?? Date.now()) {
  const group = quotaGroup(snapshot, agent, modelId);
  const exhaustedUntil = snapshot?.exhaustedUntil?.[agent] ?? null;
  const flagged = Boolean(snapshot?.exhausted?.[agent]);
  const windows = group?.windows ?? [];
  const exhausted = windows.filter(isWindowExhausted);
  const blocking = exhausted.filter(win => !(ms(win.resetsAt) <= now));
  const passed = exhausted.filter(win => ms(win.resetsAt) <= now);
  const flagActive = flagged && !(ms(exhaustedUntil) <= now);
  if (blocking.length || flagActive) {
    // The latest reset decides: a weekly block outlives a short window that already reset.
    const resets = [...blocking.map(win => win.resetsAt), ...(flagActive ? [exhaustedUntil] : [])];
    const known = resets.every(Boolean);
    const resetsAt = known ? resets.reduce((a, b) => (ms(a) >= ms(b) ? a : b)) : null;
    return { state: 'blocked', group, window: blocking[0] ?? null, blocking, resetsAt };
  }
  if (passed.length || (flagged && ms(exhaustedUntil) <= now)) {
    return { state: 'awaiting', group, window: passed[0] ?? null, blocking: [], resetsAt: null };
  }
  if (!group) return { state: 'unknown', group: null, window: null, blocking: [], resetsAt: null };
  const lowest = windows.filter(win => typeof win.remaining === 'number')
    .reduce((low, win) => (!low || win.remaining < low.remaining ? win : low), null);
  return { state: 'available', group, window: lowest ?? windows[0] ?? null, blocking: [], resetsAt: null };
}

/**
 * Compact level for the sidebar ring and model pill: the blocking window first, otherwise the lowest one.
 * @param {QuotaSnapshot|null|undefined} snapshot @param {AgentId} agent @param {string} [modelId]
 * @returns {{ remaining: number|null, tone: 'normal'|'warning'|'danger', title: string, state: Availability }|null}
 */
export function quotaLevel(snapshot, agent, modelId = '') {
  const status = modelQuota(snapshot, agent, modelId);
  const win = status.window;
  const scope = agent === 'agy' && status.group?.label ? ` ${status.group.label}` : '';
  const name = `${AGENT_LABELS[agent] || agent}${scope}`;
  if (status.state === 'blocked') {
    return { remaining: win?.remaining ?? 0, tone: 'danger', state: 'blocked',
      title: `${name} · ${t('quota.exhausted_short')}${win ? ` (${windowLabel(win.kind)})` : ''}` };
  }
  if (status.state === 'awaiting') {
    return { remaining: null, tone: 'normal', state: 'awaiting', title: `${name} · ${t('extra.localization.7')}` };
  }
  if (!win || typeof win.remaining !== 'number') return null;
  const stale = snapshot?.stale?.[agent] ? ' · ' + t('quota.stale') : '';
  return {
    remaining: win.remaining, tone: win.remaining < 0.2 ? 'warning' : 'normal', state: 'available',
    title: `${name} · ${t('remaining.dynamic.12', { pct: Math.round(win.remaining * 100) })} (${windowLabel(win.kind)})${stale}`,
  };
}

/**
 * True only when confirmed data blocks the model now.
 * @param {QuotaSnapshot|null|undefined} snapshot @param {AgentId} agent @param {string} [modelId]
 */
export function isAgentQuotaExhausted(snapshot, agent, modelId = '') {
  return modelQuota(snapshot, agent, modelId).state === 'blocked';
}

/**
 * Earliest future reset across all windows, used to schedule one sync per provider.
 * @param {QuotaSnapshot} snapshot @param {AgentId} agent @param {number} now
 */
export function nextReset(snapshot, agent, now) {
  const times = (snapshot.data[agent]?.groups ?? []).flatMap(group => group.windows)
    .map(win => ms(win.resetsAt)).concat(ms(snapshot.exhaustedUntil?.[agent] ?? null))
    .filter(time => Number.isFinite(time) && time > now);
  return times.length ? Math.min(...times) : null;
}
