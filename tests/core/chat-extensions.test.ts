import { test, expect } from 'bun:test';
import { chatExtensions, serverStore, skillLibrary, type McpTurnOptions, type SettingsRepo } from '../../src/core/chat-extensions.js';
import { probeMcp } from '../../src/core/mcp-probe.js';
import { buildArgs as claude } from '../../src/core/agents/claude.js';
import { buildArgs as codex } from '../../src/core/agents/codex.js';
import { warmPoolKey } from '../../src/core/agents/warm-pool.js';
import { createNodePlatform } from '../../src/platform/node.js';
import type { RunOptions } from '../../src/platform/contract.js';
import { mockExecResult, mockPlatform } from '../platform/mock.js';

function memoryRepo(): SettingsRepo {
  const settings = new Map<string, unknown>();
  return {
    getSetting: async (key, fallback) => (settings.has(key) ? settings.get(key) : fallback),
    setSetting: async (key, value) => { settings.set(key, structuredClone(value)); },
  };
}

const server = { name: 'demo', target: '/bin/test', args: ['a b', '"quote"', 'a,b'], enabled: true };
const url = { ...server, target: 'https://example.org/mcp', args: [] as string[] };

test('MCP settings are isolated by folder and agent and edits require a fresh snapshot', async () => {
  const repo = memoryRepo();
  const store = serverStore(repo, 'claude', '/work/project');
  await store.save(server.name, server);
  const load = (agent: string, path: string, opts: McpTurnOptions = {}) =>
    chatExtensions(repo, agent, path, '', { permission: 'edit', ...opts });
  expect((await load('claude', '/work/project/')).mcpServers).toEqual([server]);
  expect((await load('claude', '/work/other')).mcpServers).toEqual([]);
  expect((await load('codex', '/work/project')).mcpServers).toEqual([]);
  // Worktree chats keep MCP; only file writes are confined to the worktree.
  // McpTurnOptions omits protectWrites; widen here to match AgentOptions runtime callers.
  expect((await load('claude', '/work/project', { protectWrites: true } as McpTurnOptions & { protectWrites: boolean })).mcpServers).toEqual([server]);
  for (const opts of [{ remote: true }, { permission: 'read-only' }]) {
    expect((await load('claude', '/work/project', opts)).mcpServers).toEqual([]);
  }
  await store.save('demo', { ...url, enabled: false }, server);
  await expect(store.save('demo', null, server)).rejects.toThrow();
  expect((await load('claude', '/work/project')).mcpServers).toEqual([]);
  await store.save('demo', null, (await store.list())[0]);
  expect(await store.list()).toEqual([]);
});

test('only explicitly enabled servers reach isolated Claude and Codex commands', () => {
  const opts = { cwd: '/work', prompt: 'test', permission: 'edit' as const, mcpServers: [server, { ...url, name: 'web' }] };
  const args = claude(opts);
  expect(args).toContain('--strict-mcp-config');
  const data = JSON.parse(args[args.indexOf('--mcp-config') + 1]);
  expect(data.mcpServers.demo).toEqual({ type: 'stdio', command: server.target, args: server.args });
  expect(data.mcpServers.web).toEqual({ type: 'http', url: url.target });
  const config = codex(opts).find(arg => arg.startsWith('mcp_servers='));
  const parsed = Bun.TOML.parse(config ?? '') as { mcp_servers: { demo: { args: string[] }; web: { url: string } } };
  expect(parsed.mcp_servers.demo.args).toEqual(server.args);
  expect(parsed.mcp_servers.web.url).toBe(url.target);
  for (const flags of [
    { minimal: true },
    { sideChat: true },
    { permission: 'read-only' as const },
    { remote: true },
    { permission: 'ask' as const },
  ]) {
    expect(claude({ ...opts, ...flags })).not.toContain('--mcp-config');
    expect(codex({ ...opts, ...flags })).toContain('mcp_servers={}');
  }
  expect(claude({ ...opts, permission: 'ask', onApproval() {} })).toContain('--mcp-config');
  expect(claude({ ...opts, protectWrites: true })).toContain('--mcp-config');
  expect(codex({ ...opts, protectWrites: true })).not.toContain('mcp_servers={}');
  expect(warmPoolKey('claude', opts.cwd, opts)).not.toBe(warmPoolKey('claude', opts.cwd, { ...opts, mcpServers: [] }));
});

test('a global library skill is expanded only by explicit local invocation', async () => {
  const repo = memoryRepo();
  const library = skillLibrary(repo);
  const text = '---\nname: demo\ndescription: demo\n---\nGunakan contoh.';
  await library.save('demo', text);
  await expect(library.save('demo', text)).rejects.toThrow();
  expect(await library.list()).toEqual(['demo']);
  for (const agent of ['claude', 'codex', 'agy']) {
    expect((await chatExtensions(repo, agent, '/w', '/skill demo test', {})).suffix).toContain(text);
    expect((await chatExtensions(repo, agent, '/w', 'quote /skill demo', {})).suffix).toBe('');
    expect((await chatExtensions(repo, agent, '/w', '/skill demo', { remote: true })).suffix).toBe('');
  }
  await library.save('demo', null, text);
  await expect(chatExtensions(repo, 'agy', '/w', '/skill demo', {})).rejects.toThrow();
});

test('stdio probe uses a local fixture and follows tools/list cursors without calling tools', async () => {
  const program = `
    for await (const line of console) {
      const {id, method, params} = JSON.parse(line);
      if (method === 'notifications/initialized') continue;
      if (!['initialize','tools/list'].includes(method)) process.exit(1);
      const result = method === 'initialize' ? {protocolVersion: params.protocolVersion, capabilities:{tools:{}}}
        : params.cursor ? {tools:[{name:'alpha'}]} : {tools:[{name:'beta'}], nextCursor:'page2'};
      console.log(JSON.stringify({id, result, jsonrpc:'2.0'}));
    }`;
  const config = { ...server, target: process.execPath, args: ['-e', program] };
  expect(await probeMcp(createNodePlatform(), config, process.cwd())).toEqual(['alpha', 'beta']);
});

test('HTTP probe carries the session and protocol and exposes only tool names', async () => {
  const calls: Array<{ cmd: string; args: string[]; method: string }> = [];
  const platform = mockPlatform({
    proc: {
      run: async (cmd: string, args: string[], opts?: RunOptions) => {
        const msg = JSON.parse(opts?.input ?? '') as { id: number; method: string };
        calls.push({ cmd, args, method: msg.method });
        const result = msg.id === 1 ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
          : { tools: [{ name: 'search', description: 'untrusted' }] };
        return mockExecResult({ code: 0, stdout: 'HTTP/2 200\r\nmcp-session-id: s123\r\n\r\n' + JSON.stringify({ id: msg.id, result }) });
      },
    },
  });
  expect(await probeMcp(platform, url, '/work')).toEqual(['search']);
  expect(calls.map(item => item.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  expect(calls[2].args).toContain('Mcp-Session-Id: s123');
  expect(calls[2].args).toContain('MCP-Protocol-Version: 2025-06-18');
  await expect(probeMcp(platform, { ...url, target: 'file:///private' }, '/work')).rejects.toThrow();
  expect(calls).toHaveLength(3);
});

test('HTTP probe handles a local streaming endpoint with an initialized session', async () => {
  const endpoint = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const { id, method } = await request.json() as { id: number | string; method: string };
      if (method === 'initialize') return Response.json({
        jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
      }, { headers: { 'Mcp-Session-Id': 'fixture' } });
      if (request.headers.get('Mcp-Session-Id') !== 'fixture') return new Response(null, { status: 400 });
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (method !== 'tools/list') return new Response(null, { status: 403 });
      const data = JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'example' }] } });
      return new Response('event: message\ndata: ' + data + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  try {
    expect(await probeMcp(createNodePlatform(), { ...url, target: endpoint.url.href }, process.cwd())).toEqual(['example']);
  } finally {
    endpoint.stop(true);
  }
});
