// Commands the user allowed outside the sandbox for one chat. They end with the app session or its context.
import { commandGrantKey } from '../core/command-grant.js';
import type { SandboxExit } from '../core/types.js';
import { grantScope, type ChatGrantContext, type GrantChat } from './chat-network.js';

const grants = new WeakMap<GrantChat, { scope: string, keys: Set<string> }>();

export function hasCommandGrant(conv: GrantChat, context: ChatGrantContext, exit: SandboxExit | undefined) {
  const key = commandGrantKey(exit);
  const grant = grants.get(conv);
  return Boolean(key && grant?.scope === grantScope(context) && grant.keys.has(key));
}

export function addCommandGrant(conv: GrantChat, context: ChatGrantContext, exit: SandboxExit | undefined) {
  const key = commandGrantKey(exit);
  if (!key) return;
  const scope = grantScope(context);
  const grant = grants.get(conv);
  if (grant?.scope === scope) grant.keys.add(key);
  else grants.set(conv, { scope, keys: new Set([key]) });
}
