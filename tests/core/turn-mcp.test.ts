import { test, expect } from 'bun:test';
import { canGrantTurnMcp, planMcpInstruction } from '../../src/core/turn-mcp.js';
import { planPermissionKind, planPermissionRange } from '../../src/core/permission-block.js';
import { buildArgs as claude } from '../../src/core/agents/claude.js';
import { buildArgs as codex } from '../../src/core/agents/codex.js';
import { interactiveOptions } from '../../src/core/agents/interactive-process.js';
import { applyTurnOutcome, restoreTurnOutcome } from '../../src/ui/turn-outcome.js';
import { activeTurnPrompt } from '../../src/ui/turn-dock.js';
import type { ChatMessage, Conversation } from '../../src/ui/state.js';
import { must } from '../platform/mock.js';

const block = (kind: string) => 'Saya butuh data CRM.\n\n```stasiunai-permission\n' + kind + '\n```';
const server = { name: 'crm', target: 'https://example.org/mcp', args: [] as string[], enabled: true };
const convWith = (messages: ChatMessage[], running = false): Conversation =>
  ({ id: 'c1', running, messages } as unknown as Conversation);

test('Plan MCP requests are told apart from Auto requests and stay hideable', () => {
  expect(planPermissionKind(block('mcp'))).toBe('mcp');
  expect(planPermissionKind(block('auto'))).toBe('auto');
  expect(planPermissionKind('```\n```stasiunai-permission\nmcp\n```\n```')).toBeNull();
  const range = must(planPermissionRange(block('mcp')), 'permission range');
  expect(block('mcp').slice(0, range[0]).trim()).toBe('Saya butuh data CRM.');
  expect(planMcpInstruction(['crm'])).toContain('```stasiunai-permission\nmcp\n```');
});

test('MCP grants exist for local Claude, Codex, and Antigravity Plan turns', () => {
  expect(canGrantTurnMcp({ agent: 'claude', permission: 'read' })).toBe(true);
  expect(canGrantTurnMcp({ agent: 'codex', permission: 'read-only' })).toBe(true);
  expect(canGrantTurnMcp({ agent: 'agy', permission: 'read' })).toBe(true);
  expect(canGrantTurnMcp({ agent: 'agy', permission: 'read-only' })).toBe(true);
  for (const context of [
    { agent: 'agy', permission: 'edit' },
    { agent: 'agy', permission: 'ask' },
    { agent: 'agy', permission: 'read', remote: true },
    { agent: 'claude', permission: 'edit' },
    { agent: 'claude', permission: 'read', remote: true },
    { agent: 'claude', permission: 'read', minimal: true },
    { agent: 'codex', permission: 'read', sideChat: true },
  ]) {
    expect(canGrantTurnMcp(context)).toBe(false);
  }
});

test('an allowed Plan turn loads MCP without per-call prompts; otherwise MCP stays off', () => {
  const opts = { cwd: '/work', prompt: 'x', permission: 'read' as const, mcpServers: [server] };
  expect(claude(opts)).not.toContain('--mcp-config');
  expect(claude(opts)[claude(opts).indexOf('--disallowedTools') + 1]).toContain('mcp__*');
  const args = claude({ ...opts, mcpAccess: true });
  expect(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers.crm.url).toBe(server.target);
  expect(args[args.indexOf('--disallowedTools') + 1]).toBe('Artifact,Skill');
  const settings = JSON.parse(must(args.find(arg => arg.startsWith('--settings=')), 'settings arg').slice(11));
  expect(settings.permissions.allow).toEqual(['mcp__crm']);
  expect(codex({ ...opts, permission: 'read-only' })).toContain('mcp_servers={}');
  expect(codex({ ...opts, permission: 'read-only', mcpAccess: true })).not.toContain('mcp_servers={}');
});

test('a Plan MCP request becomes a retryable dock prompt that survives a reload', () => {
  const context = { agent: 'claude', prompt: 'cek crm', permission: 'read', cwd: '/work' };
  const message: ChatMessage = { id: 'a1', role: 'assistant', createdAt: 0, status: 'done', text: block('mcp'), steps: [] };
  const meta = must(applyTurnOutcome(message, context), 'turn meta');
  expect(message.mcpIssue).toEqual({ canRetry: true });
  expect(message.blocked).toBeUndefined();
  expect(meta.mcpIssue).toEqual({ canRetry: true });
  expect(activeTurnPrompt(convWith([message]))).toMatchObject({ kind: 'mcp' });
  const restored: ChatMessage = { id: 'a1', role: 'assistant', createdAt: 0, status: 'done' };
  restoreTurnOutcome(restored, meta);
  expect(restored.mcpIssue).toEqual({ canRetry: true });
  const granted: ChatMessage = { ...message, mcpIssue: undefined };
  expect(applyTurnOutcome(granted, context, { mcpAccess: true })?.mcpIssue).toEqual({ canRetry: false });
  expect(activeTurnPrompt(convWith([granted]))).toBeNull();
});

test('a Plan turn that withheld enabled MCP offers the grant even when the model asked in prose', () => {
  const context = { agent: 'claude', prompt: 'cek mcp aktif', permission: 'read', cwd: '/work' };
  const prose = 'nexwage-crm belum dimuat. Beri tahu saya dan saya akan meminta izinnya.';
  const message: ChatMessage = { id: 'a2', role: 'assistant', createdAt: 0, status: 'done', text: prose, steps: [] };
  const meta = must(applyTurnOutcome(message, context, { withheldMcp: ['nexwage-crm'] }), 'turn meta');
  expect(meta.mcpIssue).toEqual({ canRetry: true, auto: true });
  // Nothing was asked for, so the dock stays clear: the offer is a button under the answer.
  expect(activeTurnPrompt(convWith([message]))).toBeNull();
  const restored: ChatMessage = { id: 'a2', role: 'assistant', createdAt: 0, status: 'done' };
  restoreTurnOutcome(restored, meta);
  expect(restored.mcpIssue).toEqual({ canRetry: true, auto: true });
  // The agent's own question still takes the dock.
  const asking: ChatMessage = { ...message, question: { prompt: 'Lanjut?', options: [], status: 'pending' } };
  expect(activeTurnPrompt(convWith([asking]))).toMatchObject({ kind: 'question' });
  // No offer without withheld servers, after a grant, outside Plan, or for a failed turn.
  const cases: Array<[typeof context, { withheldMcp?: string[]; mcpAccess?: boolean }, NonNullable<ChatMessage['status']>]> = [
    [context, {}, 'done'],
    [context, { withheldMcp: ['x'], mcpAccess: true }, 'done'],
    [{ ...context, permission: 'edit' }, { withheldMcp: ['x'] }, 'done'],
    [context, { withheldMcp: ['x'] }, 'error'],
  ];
  for (const [ctx, env, status] of cases) {
    const other: ChatMessage = { id: 'a3', role: 'assistant', createdAt: 0, status, text: prose, steps: [] };
    applyTurnOutcome(other, ctx, env);
    expect(other.mcpIssue).toBeUndefined();
  }
  expect(planMcpInstruction(['crm'])).toContain('Never ask in prose');
});

test('interactiveOptions forwards agy Plan MCP and network grants and omits servers when ungranted', () => {
  const ungranted = interactiveOptions('agy', { prompt: '', cwd: '/work', permission: 'read-only', mcpServers: [server] }, '/work');
  expect(ungranted.servers).toEqual([]);
  expect(ungranted.mcpAccess).toBe(false);
  expect(ungranted.networkAccess).toBe(false);

  const granted = interactiveOptions('agy', {
    prompt: '', cwd: '/work', permission: 'read-only', mcpServers: [server], mcpAccess: true, networkAccess: true,
  }, '/work');
  expect(must(granted.servers, 'agy servers').map(s => s.name)).toEqual(['crm']);
  expect(granted.mcpAccess).toBe(true);
  expect(granted.networkAccess).toBe(true);
});

test('Plan network permission blocks and Antigravity web denials trigger the network grant dock', () => {
  expect(planPermissionKind(block('network'))).toBe('network');
  const range = must(planPermissionRange(block('network')), 'network permission range');
  expect(block('network').slice(0, range[0]).trim()).toBe('Saya butuh data CRM.');

  for (const agent of ['claude', 'codex', 'agy']) {
    const context = { agent, prompt: 'cari berita', permission: 'read', cwd: '/work' };
    const message: ChatMessage = { id: `net-${agent}`, role: 'assistant', createdAt: 0, status: 'done', text: block('network'), steps: [] };
    applyTurnOutcome(message, context);
    expect(message.networkIssue).toEqual({ canRetry: true });
    expect(message.blocked).toBeUndefined();
    expect(activeTurnPrompt(convWith([message]))).toMatchObject({ kind: 'network' });
  }

  for (const denial of [
    { tool: 'search_web', write: false },
    { tool: 'read_url_content', write: false },
    { tool: 'Fetch', write: false, web: true },
  ]) {
    const context = { agent: 'agy', prompt: 'cari web', permission: 'read-only', cwd: '/work' };
    const message: ChatMessage = { id: 'web-deny', role: 'assistant', createdAt: 0, status: 'done', text: 'Gagal akses web.', steps: [], denials: [denial] };
    applyTurnOutcome(message, context);
    expect(message.networkIssue).toEqual({ canRetry: true });
    expect(message.blocked).toBeUndefined();
    expect(activeTurnPrompt(convWith([message]))).toMatchObject({ kind: 'network' });
  }
});
