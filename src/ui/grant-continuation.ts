// What a granted permission should tell the session: the grant, the blocked step, and the request if it is old.

import { continuationStep, type Continuation } from '../core/continuation.js';
import type { AgentPermission } from './task-queue.js';
import type { ChatMessage, Conversation } from './state.js';

const PLAN_TOOLS = new Set(['Plan', 'ExitPlanMode']);

export function grantContinuation(
  conv: Conversation, message: ChatMessage, grant: { permission?: AgentPermission; networkAccess?: boolean; mcpAccess?: boolean }, request: string,
): Continuation {
  const kind = grant.mcpAccess ? 'mcp' : grant.networkAccess ? 'network' : grant.permission === 'ask' ? 'ask' : 'auto';
  let step: string | undefined;
  if ((kind === 'auto' || kind === 'ask') && message.blocked && !PLAN_TOOLS.has(message.blocked.tool)) {
    step = continuationStep(message.blocked.tool, message.blocked.path);
  } else if (kind === 'network') {
    const denial = message.denials?.find(item => item.web);
    step = continuationStep(denial?.tool, denial?.path);
  }
  // Later answers moved the session on, so "where you stopped" would point at the wrong request.
  const latest = conv.messages.findLast(item => item.role === 'assistant');
  // A reloaded row carries the stored id as its own id, while the one on screen keeps it in `storedId`.
  const ids = [message.id, message.storedId].filter(Boolean);
  const isLatest = [latest?.id, latest?.storedId].some(id => id && ids.includes(id));
  if (latest && !isLatest) {
    const quoted = continuationStep(request);
    step = [`permintaan "${quoted}"`, step].filter(Boolean).join(', ');
  }
  return { grant: kind, ...(step ? { step } : {}) };
}
