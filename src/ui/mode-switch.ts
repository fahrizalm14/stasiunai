// Moving a Claude session in or out of Plan changes its tools, so the whole prompt cache is written again.

import { CLAUDE_CACHE_TTL_MS } from '../core/agents/model-pin.js';
import { activeSessionContext, CONTEXT_WARN_TOKENS } from './context-meter.js';
import type { Conversation } from './state.js';

const isPlan = (permission: string | null | undefined): boolean => permission === 'read' || permission === 'read-only';

/**
 * Tokens the next turn would write again after a mode change, or 0 when compacting first saves little:
 * a small context, the same tools, or a cache that already expired.
 * @param from used when the last turn's own permission is unknown
 */
export function modeSwitchTokens(
  conv: Conversation | null,
  from: string,
  to: string,
  now = Date.now(),
): number {
  if (conv?.activeAgent !== 'claude' || !conv.persisted || conv.running || !conv.sessions?.claude) return 0;
  const last = conv.messages.findLast(message => message.role === 'assistant' && message.agent === 'claude');
  if (!last || isPlan(last.retryContext?.permission ?? from) === isPlan(to)) return 0;
  if (now - (last.createdAt + (last.durationMs ?? 0)) >= CLAUDE_CACHE_TTL_MS) return 0;
  const context = activeSessionContext(conv);
  return context?.known && context.tokens >= CONTEXT_WARN_TOKENS ? context.tokens : 0;
}
