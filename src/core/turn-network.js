// Network grants are separate from filesystem and command permissions.
export function canGrantTurnNetwork({ agent, permission, protectWrites, remote, minimal }) {
  if (minimal || remote) return false;
  if (agent === 'agy') return ['ask', 'edit', 'workspace-write', 'full'].includes(permission);
  if (agent !== 'codex') return false;
  return permission === 'ask' || (protectWrites && ['edit', 'workspace-write', 'full'].includes(permission));
}

const CONNECTION_ERROR = /\b(?:could not resolve (?:host|proxy)|temporary failure in name resolution|name or service not known|nodename nor servname provided|ENOTFOUND|EAI_AGAIN|ENETUNREACH|network is unreachable|ERR_NETWORK_ACCESS_DENIED|network access (?:is )?(?:disabled|denied|blocked))\b/i;

export function hasTurnConnectionFailure(message) {
  return CONNECTION_ERROR.test(message.error?.code ?? '') || CONNECTION_ERROR.test(message.error?.message ?? '')
    || (message.steps ?? []).some(step => step.kind === 'command' && step.state === 'error'
      && CONNECTION_ERROR.test(step.detail));
}
