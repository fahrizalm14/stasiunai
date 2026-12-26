// Keep a Claude session on the model its alias resolved to while the prompt cache is alive.
// An alias such as `opus` can move to a newer model mid-session, which rewrites the whole cache.

/** Claude Code writes its prompt cache with a one-hour lifetime. */
export const CLAUDE_CACHE_TTL_MS = 60 * 60_000;

const pins = new WeakMap<object, { sessionId: string; model: string; resolved: string; usedAt: number }>();

export function rememberModel(conv: object, { sessionId, model, resolved }: { sessionId: string; model?: string; resolved?: string }, now = Date.now()) {
  if (sessionId && model && resolved) pins.set(conv, { sessionId, model, resolved, usedAt: now });
}

/** The cache lifetime restarts with every request, so a finished turn extends the pin. */
export function settleModelPin(conv: object, status: unknown, now = Date.now()) {
  const pin = pins.get(conv);
  if (!pin) return;
  // A retired model must not keep failing: the next turn resolves the alias again.
  if (status === 'error') pins.delete(conv);
  else pin.usedAt = now;
}

export function pinnedModel(conv: object, { agent, sessionId, model }: { agent: string; sessionId?: string; model?: string }, now = Date.now()) {
  const pin = pins.get(conv);
  return agent === 'claude' && pin && pin.sessionId === sessionId && pin.model === model
    && now - pin.usedAt < CLAUDE_CACHE_TTL_MS ? pin.resolved : undefined;
}
