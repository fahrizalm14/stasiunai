// Chat grants live for the current app session and apply to the approved execution context.
const grants = new WeakMap();

function scope({ agent, permission, cwd, remote }) {
  return JSON.stringify([agent, permission, cwd, Boolean(remote)]);
}

export function chatNetworkContext(conv) {
  return {
    agent: conv.activeAgent, permission: conv.activePermission, cwd: conv.cwd,
    remote: conv.activeAgent === 'agy' && Boolean(conv.remote),
  };
}

/** @param {any} conv @param {any} [context] */
export function hasChatNetwork(conv, context = chatNetworkContext(conv)) {
  return grants.get(conv) === scope(context);
}

export function setChatNetwork(conv, context) {
  if (context) grants.set(conv, scope(context));
  else grants.delete(conv);
}

export function canRevokeChatNetwork(conv) {
  return grants.has(conv);
}
