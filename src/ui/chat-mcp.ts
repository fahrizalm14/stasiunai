// Chat-wide Plan MCP grants live for the current app session, scoped like network grants.
import { chatNetworkContext, grantScope } from './chat-network.js';
import type { ChatGrantContext, GrantChat } from './chat-network.js';

const grants = new WeakMap<GrantChat, string>();

export function hasChatMcp(conv: GrantChat, context: ChatGrantContext = chatNetworkContext(conv)) {
  return grants.get(conv) === grantScope(context);
}

export function setChatMcp(conv: GrantChat, context?: ChatGrantContext | null) {
  if (context) grants.set(conv, grantScope(context));
  else grants.delete(conv);
}
