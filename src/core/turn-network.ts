// Network grants are separate from filesystem and command permissions.

export interface TurnNetworkContext {
  agent?: string;
  permission?: string;
  protectWrites?: boolean;
  remote?: boolean;
  minimal?: boolean;
}

/** The parts of a chat message that network failure detection reads. */
export interface NetworkFailureMessage {
  error?: { code?: string | null; message?: string | null } | null;
  steps?: readonly NetworkFailureStep[] | null;
}

/** Step fields read by connection-failure detection; loose so untyped chat messages fit. */
export interface NetworkFailureStep {
  kind?: string;
  state?: string;
  detail?: string | null;
}

const EDITABLE_PERMISSIONS: readonly string[] = ['ask', 'edit', 'workspace-write', 'full'];

export function canGrantTurnNetwork({ agent, permission, protectWrites, remote, minimal }: TurnNetworkContext): boolean {
  if (minimal || remote) return false;
  const plan = permission === 'read-only' || permission === 'read';
  const editable = EDITABLE_PERMISSIONS.includes(permission ?? '');
  if (agent === 'agy' || agent === 'claude') return plan || editable;
  if (agent !== 'codex') return false;
  return plan || permission === 'ask' || Boolean(protectWrites && editable);
}

const CONNECTION_ERROR = /\b(?:could not resolve (?:host|proxy)|temporary failure in name resolution|name or service not known|nodename nor servname provided|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNRESET|ETIMEDOUT|ECONNREFUSED|ECONNABORTED|EPIPE|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_CONNECTION_TIMED_OUT|ERR_SOCKET_NOT_CONNECTED|no route to host|network is unreachable|ERR_NETWORK_ACCESS_DENIED|network access (?:is )?(?:disabled|denied|blocked)|socket hang up|fetch failed|connection reset(?: by peer)?|connection refused|connection timed out|request timed out|network error)\b/i;

const CONNECT_FAILURE = /\b(?:error connecting to api\.github\.com|connect(?:ion)?(?:\(\))?\s*:?\s*(?:EPERM|EACCES|operation not permitted|permission denied))\b/i;

function isConnectionFailure(detail: string | null | undefined): boolean {
  return CONNECTION_ERROR.test(detail ?? '') || CONNECT_FAILURE.test(detail ?? '');
}

export function hasTurnConnectionFailure(message: NetworkFailureMessage): boolean {
  return isConnectionFailure(message.error?.code) || isConnectionFailure(message.error?.message)
    || (message.steps ?? []).some(step => ['command', 'tool'].includes(step.kind ?? '') && step.state === 'error'
      && isConnectionFailure(step.detail));
}
