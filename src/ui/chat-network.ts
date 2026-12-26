// Chat grants live for the current app session and apply to the approved execution context.
import type { Conversation } from './state.js';

/** The execution context a grant was approved for; any change in it voids the grant. */
export interface ChatGrantContext {
  agent?: string;
  permission?: string;
  cwd?: string;
  remote?: boolean;
}

/** The parts of a chat that decide its grant context. */
export type GrantChat = Pick<Conversation, 'activeAgent' | 'activePermission' | 'cwd'> & { remote?: boolean };

const grants = new WeakMap<GrantChat, string>();

export function grantScope({ agent, permission, cwd, remote }: ChatGrantContext): string {
  return JSON.stringify([agent, permission, cwd, Boolean(remote)]);
}

export function chatNetworkContext(conv: GrantChat) {
  return {
    agent: conv.activeAgent, permission: conv.activePermission, cwd: conv.cwd,
    remote: conv.activeAgent === 'agy' && Boolean(conv.remote),
  };
}

export function hasChatNetwork(conv: GrantChat, context: ChatGrantContext = chatNetworkContext(conv)) {
  return grants.get(conv) === grantScope(context);
}

export function setChatNetwork(conv: GrantChat, context?: ChatGrantContext | null) {
  if (context) grants.set(conv, grantScope(context));
  else grants.delete(conv);
}

export function canRevokeChatNetwork(conv: GrantChat) {
  return grants.has(conv);
}
