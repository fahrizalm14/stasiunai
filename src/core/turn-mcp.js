// MCP grants for StasiunAI Plan turns mirror network grants: the model asks with a trailing
// `stasiunai-permission` block, the user allows a retry for the turn or the chat, and every tool of the
// enabled servers can then run without a prompt. Other presets keep their usual MCP rules.

/** @param {{agent?: string, permission?: string, remote?: boolean, minimal?: boolean, sideChat?: boolean}} context */
export function canGrantTurnMcp({ agent, permission, remote, minimal, sideChat } = {}) {
  if (minimal || remote || sideChat) return false;
  // Antigravity loads MCP only through its interactive Tanya session.
  return (permission === 'read' || permission === 'read-only') && (agent === 'claude' || agent === 'codex');
}

/** @param {string[]} names enabled MCP servers that were not loaded for this Plan turn */
export function planMcpInstruction(names) {
  return 'MCP servers enabled but not loaded in StasiunAI Plan: ' + JSON.stringify(names) + '. '
    + 'If the request needs one of them, names one, asks about MCP, or you would offer to use or request it, '
    + 'end your reply with this exact block as the very last lines (no text after it) so StasiunAI asks the user to allow MCP. '
    + 'Never ask in prose (for example "tell me and I will request permission"); the block is the only way to request it:'
    + '\n\n\x60\x60\x60stasiunai-permission\nmcp\n\x60\x60\x60';
}
