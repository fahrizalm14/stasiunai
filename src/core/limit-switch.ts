// Decide when to offer "continue with another agent" and which one to suggest.

import { isAgentQuotaExhausted, quotaLevel, type AgentId, type QuotaSnapshot } from './quota.js';

export const AGENT_IDS: readonly AgentId[] = ['claude', 'codex', 'agy'];

export interface LimitInfo {
  status?: string | null;
  utilization?: number | null;
}

export interface SuggestAgentInput {
  snapshot?: QuotaSnapshot | null;
  current: string;
  models?: Record<string, string>;
  agents?: readonly string[];
}

export interface SuggestedAgent {
  agent: AgentId;
  remaining: number | null;
}

function isAgentId(value: string): value is AgentId {
  return (AGENT_IDS as readonly string[]).includes(value);
}

/** True only when the agent is really blocked (not merely close to the limit). */
export function isLimitBlocking(limit: LimitInfo | null | undefined): boolean {
  if (!limit) return false;
  if (limit.status && !['allowed', 'allowed_warning'].includes(limit.status)) return true;
  return typeof limit.utilization === 'number' && limit.utilization >= 1;
}

/**
 * Pick the other agent with the most remaining quota; skip exhausted ones.
 * Unknown quota counts as available but ranks below a known healthy one.
 * Names that are not known agents are ignored.
 */
export function suggestAgent({ snapshot = null, current, models = {}, agents = AGENT_IDS }: SuggestAgentInput): SuggestedAgent | null {
  const options = agents
    .filter(isAgentId)
    .filter(agent => agent !== current && !isAgentQuotaExhausted(snapshot, agent, models[agent] ?? ''))
    .map(agent => ({ agent, remaining: quotaLevel(snapshot, agent, models[agent] ?? '')?.remaining ?? null }));
  options.sort((a, b) => (b.remaining ?? -1) - (a.remaining ?? -1) || agents.indexOf(a.agent) - agents.indexOf(b.agent));
  return options[0] ?? null;
}
