/** @param {unknown} value */
const count = value => (Number.isFinite(value) && Number(value) > 0 ? Number(value) : 0);

/** ACP reports input without cached tokens, while the app counts them as input for every agent. */
export function inclusiveInput(uncached, cacheRead, cacheWrite) {
  return count(uncached) + count(cacheRead) + count(cacheWrite);
}

/**
 * Correct ACP turns saved before the input count included cached tokens. Those rows have a context
 * window and no `usageScope`; stream-json rows never stored a window and already include the cache.
 * @param {any[]} messages
 */
export function restoreAgyHistoryUsage(messages) {
  return messages.map(row => {
    const { usage } = row;
    if (row.agent !== 'agy' || !(usage?.contextWindow > 0) || usage.usageScope) return row;
    return { ...row, usage: { ...usage, usageScope: 'turn',
      inputTokens: inclusiveInput(usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens) } };
  });
}
