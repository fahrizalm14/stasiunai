import type { UsageEvent } from './stream-state.js';

type Usage = Partial<Omit<UsageEvent, 'type'>>;

const count = (value: unknown) => (Number.isFinite(value) && Number(value) > 0 ? Number(value) : 0);

/** ACP reports input without cached tokens, while the app counts them as input for every agent. */
export function inclusiveInput(uncached: unknown, cacheRead: unknown, cacheWrite: unknown) {
  return count(uncached) + count(cacheRead) + count(cacheWrite);
}

/**
 * Correct ACP turns saved before the input count included cached tokens. Those rows have a context
 * window and no `usageScope`; stream-json rows never stored a window and already include the cache.
 */
export function restoreAgyHistoryUsage<Row extends { agent?: string | null; usage?: Usage | null }>(messages: Row[]): Row[] {
  return messages.map(row => {
    const { usage } = row;
    if (row.agent !== 'agy' || !usage || !((usage.contextWindow ?? 0) > 0) || usage.usageScope) return row;
    return { ...row, usage: { ...usage, usageScope: 'turn',
      inputTokens: inclusiveInput(usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens) } };
  });
}
