// MCP grants for StasiunAI Plan turns mirror network grants: the model asks with a trailing
// `stasiunai-permission` block, the user allows a retry for the turn or the chat, and every tool of the
// enabled servers can then run without a prompt. Other presets keep their usual MCP rules.

export interface TurnMcpContext {
  agent?: string;
  permission?: string;
  remote?: boolean;
  minimal?: boolean;
  sideChat?: boolean;
}

export function canGrantTurnMcp({ agent, permission, remote, minimal, sideChat }: TurnMcpContext = {}): boolean {
  if (minimal || remote || sideChat) return false;
  return (permission === 'read' || permission === 'read-only') && (agent === 'claude' || agent === 'codex' || agent === 'agy');
}

export const PLAN_MCP_HEADER = 'MCP enabled but not loaded in StasiunAI Plan:';

/** @param names enabled MCP servers that were not loaded for this Plan turn */
export function planMcpInstruction(names: string[]): string {
  return `${PLAN_MCP_HEADER} ${JSON.stringify(names)}. `
    + 'If needed, mentioned, or asked about MCP, ask before any other tool call: end with this exact final block (no trailing text). '
    + 'Never ask in prose:\n\n\x60\x60\x60stasiunai-permission\nmcp\n\x60\x60\x60';
}
