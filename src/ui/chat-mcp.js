// Chat-wide Plan MCP grants live for the current app session, scoped like network grants.
import { chatNetworkContext } from './chat-network.js';

const grants = new WeakMap();

function scope({ agent, permission, cwd, remote }) {
  return JSON.stringify([agent, permission, cwd, Boolean(remote)]);
}

/** @param {any} conv @param {any} [context] */
export function hasChatMcp(conv, context = chatNetworkContext(conv)) {
  return grants.get(conv) === scope(context);
}

export function setChatMcp(conv, context) {
  if (context) grants.set(conv, scope(context));
  else grants.delete(conv);
}
