// Decide when to offer "continue with another agent" and which one to suggest.

import { isAgentQuotaExhausted, quotaLevel } from './quota.js';

export const AGENT_IDS = ['claude', 'codex', 'agy'];

/**
 * True only when the agent is really blocked (not merely close to the limit).
 * @param {{ status?: string|null, utilization?: number|null }|null|undefined} limit
 */
export function isLimitBlocking(limit) {
  if (!limit) return false;
  if (limit.status && !['allowed', 'allowed_warning'].includes(limit.status)) return true;
  return typeof limit.utilization === 'number' && limit.utilization >= 1;
}

/**
 * Pick the other agent with the most remaining quota; skip exhausted ones.
 * Unknown quota counts as available but ranks below a known healthy one.
 * @param {{ snapshot?: import('./quota-status.js').QuotaSnapshot|null, current: string, models?: Record<string, string>, agents?: string[] }} input
 * @returns {{ agent: string, remaining: number|null }|null}
 */
export function suggestAgent({ snapshot = null, current, models = {}, agents = AGENT_IDS }) {
  const options = agents
    .filter(agent => agent !== current && !isAgentQuotaExhausted(snapshot, /** @type {any} */ (agent), models[agent] ?? ''))
    .map(agent => ({ agent, remaining: quotaLevel(snapshot, /** @type {any} */ (agent), models[agent] ?? '')?.remaining ?? null }));
  options.sort((a, b) => (b.remaining ?? -1) - (a.remaining ?? -1) || agents.indexOf(a.agent) - agents.indexOf(b.agent));
  return options[0] ?? null;
}
