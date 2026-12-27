// Map Antigravity ACP tool calls to steps and permission decisions.
import { agyStepInfo } from '../step-info.js';

import { finite, record, records, text, type CliRecord } from './cli-data.js';
import type { AgentEvent, StepEvent, StepInfo } from './common.js';
import type { McpCallRef } from '../types.js';
const ACP_WEB_TOOL_RE = /^(?:web_?fetch|web_?search|read_url(?:_content)?|search_web|fetch_?url|http_?get)$/i;
const ACP_WEB_TITLE_RE = /\b(?:search[ _-]web|web[ _-]search|web[ _-]fetch|read[ _-]url|fetch[ _-]url)\b/i;
const ACP_BUILTIN_NON_MCP_RE = /^(?:read_file|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|run_command|manage_task|update_steps|send_message|schedule|invoke_subagent|define_subagent|manage_subagents|run_workflow|swarm|ask_question|exit_plan_mode|search_web|read_url(?:_content)?)$/i;

export function isAcpWebTool(tool: CliRecord, write: boolean, command: string) {
  if (write || command || tool.kind === 'execute') return false;
  if (tool.kind === 'fetch') return true;
  const title = text(tool.title).trim();
  return ACP_WEB_TOOL_RE.test(title) || ACP_WEB_TITLE_RE.test(title);
}

/** agy runs every MCP tool through one `call_mcp_tool` action of kind `execute`. */
export function acpMcpCall(tool: CliRecord): McpCallRef | null {
  const raw = record(tool.rawInput);
  const server = text(raw.ServerName);
  const name = text(raw.ToolName);
  if (!server || !name || text(raw.CommandLine) || text(raw.command)) return null;
  if (tool.name !== undefined && tool.name !== 'call_mcp_tool') return null;
  return { server, tool: name, args: record(raw.Arguments) };
}

export function isAcpMcpTool(tool: CliRecord, write: boolean, command: string, allPaths: string[], servers?: { name: string }[]) {
  const call = acpMcpCall(tool);
  if (call) return !write && !command && !allPaths.length && Boolean(servers?.some(server => server.name === call.server));
  if (!servers?.length || write || command || tool.kind === 'execute' || allPaths.length) return false;
  const title = text(tool.title).trim();
  if (!title || ACP_BUILTIN_NON_MCP_RE.test(title)) return false;
  if (/^mcp[_:/-]/i.test(title) || record(tool._meta).mcp || record(tool._meta).serverName) return true;
  const names = servers.map(s => text(s?.name)).filter(Boolean);
  if (names.some(name => new RegExp(`(?:^|[\\s(:/])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s):/._-])`, 'i').test(title))) {
    return true;
  }
  return !tool.kind || tool.kind === 'other' || tool.kind === 'tool';
}

export function acpToolKind(kind: unknown): StepEvent['kind'] {
  if (kind === 'execute') return 'command';
  if (['edit', 'delete', 'move', 'read', 'search'].includes(text(kind))) return 'file';
  if (kind === 'think') return 'thinking';
  return 'tool';
}

export function acpStepInfo(item: CliRecord): StepInfo | undefined {
  const raw = record(item.rawInput);
  const command = text(raw.CommandLine) || text(raw.command);
  if (item.kind === 'execute') return command ? { op: 'command', command: command.slice(0, 400) } : undefined;
  const path = records(item.locations).map(loc => text(loc.path)).find(Boolean)
    || text(raw.TargetFile) || text(raw.AbsolutePath)
    || text(raw.Path) || text(raw.path) || text(raw.file_path);
  if (item.kind === 'read') return path ? { op: 'read', path } : undefined;
  if (item.kind === 'search') return path ? { op: 'search', path } : undefined;
  if (item.kind === 'delete') return path ? { op: 'delete', path } : undefined;
  if (['edit', 'move'].includes(text(item.kind))) {
    const hasEdit = Array.isArray(raw.ReplacementChunks) || Array.isArray(raw.Edits)
      || Object.hasOwn(raw, 'TargetContent') || Object.hasOwn(raw, 'ReplacementContent')
      || Object.hasOwn(raw, 'Target') || Object.hasOwn(raw, 'Replacement');
    const hasCreate = !hasEdit && (Object.hasOwn(raw, 'CodeContent') || Object.hasOwn(raw, 'Content'));
    if (hasCreate || hasEdit) {
      const fromRaw = agyStepInfo(hasCreate ? 'write' : 'edit', raw);
      if (fromRaw) return fromRaw;
    }
    return path ? { op: 'edit', path } : undefined;
  }
  return agyStepInfo(text(item.title) || text(item.kind), item.rawInput);
}

/**
 * Follow commands agy moves to the background: `WaitMsBeforeAsync` elapsed while the agent kept working.
 */
export function createAcpBackground(emit: (event: AgentEvent) => void) {
  const commands = new Map<string, { startedAt: number; wait: number; background: boolean; step: StepEvent }>();
  return {
    /** Decorate one command step with its background state. */
    track(item: CliRecord, event: StepEvent & { key: string }): StepEvent {
      const raw = record(item.rawInput);
      const wait = raw.WaitMsBeforeAsync;
      if (event.kind !== 'command' || !finite(wait)) return event;
      const entry = commands.get(event.key) ?? { startedAt: Date.now(), wait, background: raw.IsDaemon === true };
      const next = entry.background ? { ...event, background: true } : event;
      if (event.state === 'running') commands.set(event.key, { ...entry, step: event });
      else commands.delete(event.key);
      return next;
    },
    /** The agent moved on, so a command that outlived its wait is running in the background. */
    advance(currentKey?: string) {
      for (const [key, entry] of commands) {
        if (key === currentKey || entry.background || Date.now() - entry.startedAt < entry.wait) continue;
        entry.background = true;
        emit({ ...entry.step, background: true });
      }
    },
  };
}
