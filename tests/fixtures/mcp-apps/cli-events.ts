// Events of the three CLIs for one MCP call. The shapes were captured from real runs (Claude Code 2.1.358,
// codex-cli 0.180.0, Antigravity ACP); every ID and value is replaced by a made-up one.
import * as claude from '../../../src/core/agents/claude.js';
import * as codex from '../../../src/core/agents/codex.js';
import { interactiveProtocol } from '../../../src/core/agents/interactive-protocols.js';
import type { AgentEvent } from '../../../src/core/types.js';

export interface FakeCall { id: string; tool: string; args: Record<string, unknown>; text?: string; failed?: boolean }
export interface CliEvents {
  /** `_meta` the CLI sends to the MCP server with the call. */
  meta(id: string): Record<string, unknown>;
  start(call: FakeCall): AgentEvent[];
  end(call: FakeCall): AgentEvent[];
}
const SERVER = 'uji';

function claudeEvents(): CliEvents {
  const state = {};
  const line = (value: unknown) => claude.parseLine(JSON.stringify(value), state);
  return {
    meta: id => ({ 'claudecode/toolUseId': id, progressToken: 3 }),
    start: ({ id, tool, args }) => [
      ...line({ type: 'stream_event', session_id: 'S', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: `mcp__${SERVER}__${tool}`, input: {} } } }),
      ...line({ type: 'assistant', parent_tool_use_id: null, session_id: 'S', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: `mcp__${SERVER}__${tool}`, input: args }] } }),
    ],
    end: ({ id, text = 'ok', failed }) => line({ type: 'user', session_id: 'S', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: text, ...(failed ? { is_error: true } : {}) }] } }),
  };
}

function codexExecEvents(): CliEvents {
  const state = {};
  const line = (type: string, { id, tool, args }: FakeCall, more: object) => codex.parseLine(JSON.stringify({
    type, item: { id, type: 'mcp_tool_call', server: SERVER, tool, arguments: args, ...more },
  }), state);
  return {
    // `exec` numbers its items itself, so the ID in the events is not the call ID sent to the server.
    meta: id => ({ callId: `call-${id}` }),
    start: call => line('item.started', call, { status: 'in_progress', result: null, error: null }),
    end: call => line('item.completed', call, call.failed ? { status: 'failed', error: { message: 'Ditolak' }, result: null }
      : { status: 'completed', result: { content: [{ type: 'text', text: call.text ?? 'ok' }] }, error: null }),
  };
}

function rpcEvents(agent: 'codex' | 'agy') {
  let events: AgentEvent[] = [];
  const client = interactiveProtocol({ agent, cwd: '/w', prompt: 'x', permission: 'edit' }, () => {}, event => events.push(event), event => { if (event) events.push(event); });
  client.start();
  client.receive({ id: 'init', result: {} });
  if (agent === 'codex') client.receive({ id: 'settings', result: { config: {} } });
  client.receive({ id: 'open', result: agent === 'codex' ? { thread: { id: 'S' } } : { sessionId: 'S' } });
  if (agent === 'codex') client.receive({ id: 'run', result: { turn: { id: 'T' } } });
  return (method: string, params: Record<string, unknown>) => {
    events = [];
    client.receive({ method, params });
    return events;
  };
}

function codexAppEvents(): CliEvents {
  const notify = rpcEvents('codex');
  const item = (method: string, { id, tool, args }: FakeCall, more: object) => notify(method, { threadId: 'S', turnId: 'T', item: {
    type: 'mcpToolCall', id, server: SERVER, tool, arguments: args, mcpAppResourceUri: 'ui://stasiun-test/table', ...more,
  } });
  return {
    meta: id => ({ callId: id, threadId: 'S' }),
    start: call => item('item/started', call, { status: 'inProgress', result: null, error: null }),
    end: call => item('item/completed', call, call.failed ? { status: 'failed', result: null, error: { message: 'Ditolak' } }
      : { status: 'completed', error: null, result: { content: [{ type: 'text', text: call.text ?? 'ok' }], structuredContent: null, _meta: null } }),
  };
}

function agyEvents(): CliEvents {
  const notify = rpcEvents('agy');
  const update = (sessionUpdate: string, { id, tool, args }: FakeCall, more: object) => notify('session/update', { sessionId: 'S', update: {
    sessionUpdate, toolCallId: id, name: 'call_mcp_tool', kind: 'execute', title: `MCP Tool ${tool}`,
    rawInput: { Arguments: args, ServerName: SERVER, ToolName: tool }, ...more,
  } });
  return {
    // Antigravity sends no call ID to the server.
    meta: () => ({ 'antigravity.google/conversation_id': 'S', progressToken: 1 }),
    start: call => update('tool_call', call, { status: 'in_progress' }),
    end: call => update('tool_call_update', call, { status: call.failed ? 'failed' : 'completed', rawOutput: call.text ?? 'ok',
      content: [{ type: 'content', content: { type: 'text', text: call.text ?? 'ok' } }] }),
  };
}

export const CLIS: Record<string, () => CliEvents> = {
  'Claude Code': claudeEvents, 'Codex app-server': codexAppEvents, 'Codex exec': codexExecEvents, Antigravity: agyEvents,
};
