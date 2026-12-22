// Keep a Claude session on the model its alias resolved to while the prompt cache is alive.
// An alias such as `opus` can move to a newer model mid-session, which rewrites the whole cache.

/** Claude Code writes its prompt cache with a one-hour lifetime. */
export const CLAUDE_CACHE_TTL_MS = 60 * 60_000;

/** @type {WeakMap<object, {sessionId: string, model: string, resolved: string, usedAt: number}>} */
const pins = new WeakMap();

/** @param {object} conv @param {{sessionId: string, model?: string, resolved?: string}} session */
export function rememberModel(conv, { sessionId, model, resolved }, now = Date.now()) {
  if (sessionId && model && resolved) pins.set(conv, { sessionId, model, resolved, usedAt: now });
}

/** The cache lifetime restarts with every request, so a finished turn extends the pin. */
export function settleModelPin(conv, status, now = Date.now()) {
  const pin = pins.get(conv);
  if (!pin) return;
  // A retired model must not keep failing: the next turn resolves the alias again.
  if (status === 'error') pins.delete(conv);
  else pin.usedAt = now;
}

/** @param {object} conv @param {{agent: string, sessionId?: string, model?: string}} turn */
export function pinnedModel(conv, { agent, sessionId, model }, now = Date.now()) {
  const pin = pins.get(conv);
  return agent === 'claude' && pin && pin.sessionId === sessionId && pin.model === model
    && now - pin.usedAt < CLAUDE_CACHE_TTL_MS ? pin.resolved : undefined;
}
