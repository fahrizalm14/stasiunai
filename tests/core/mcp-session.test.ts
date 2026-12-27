import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeMcp } from '../../src/core/mcp-probe.js';
import { sseReader } from '../../src/core/mcp/protocol.js';
import { type McpEndpoint, type McpSession, openMcpSession } from '../../src/core/mcp/session.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { type HttpFixtureOptions, startHttpFixture, withFixtureCurl } from '../fixtures/mcp-apps/http.js';

const platform = createNodePlatform();
const dir = mkdtempSync(join(tmpdir(), 'mcp-session-'));
const stdioEntry = join(import.meta.dir, '../fixtures/mcp-apps/stdio.ts');
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const item of cleanup.splice(0).reverse()) await item(); });

async function open(server: McpEndpoint, options: { timeoutMs?: number; apps?: boolean; platform?: typeof platform } = {}): Promise<McpSession> {
  const session = await openMcpSession({ platform, server, cwd: dir, ...options });
  cleanup.push(() => session.close());
  return session;
}
function http(options: HttpFixtureOptions = {}) {
  const fixture = startHttpFixture(options);
  cleanup.push(() => fixture.stop());
  const headers: Record<string, string> = options.token ? { Authorization: 'Bearer ' + options.token } : {};
  return { fixture, endpoint: { url: fixture.url, headers } };
}
function simulatedHttp(options: HttpFixtureOptions = {}) {
  const { fixture, url, platform: fixturePlatform } = withFixtureCurl(platform, options);
  return { fixture, open: (options?: { apps?: boolean }) => open({ url, headers: {} }, { platform: fixturePlatform, ...options }) };
}
const stdio = (env?: Record<string, string>): McpEndpoint => ({ command: process.execPath, args: [stdioEntry], ...(env ? { env } : {}) });
function script(source: string): McpEndpoint {
  const path = join(dir, crypto.randomUUID() + '.js');
  writeFileSync(path, source);
  return { command: process.execPath, args: [path] };
}
const code = async (work: Promise<unknown>) => work.then(() => 'resolved', error => error.code);

describe('MCP session', () => {
  async function checkTransportParity(sessions: McpSession[]) {
    const lists = await Promise.all(sessions.map(item => item.listTools()));
    expect(lists[0].map(item => item.name)).toEqual(['show_rows', 'filter_rows', 'plain_text', 'call_count']);
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[2]).toEqual(lists[0]);
    const results = await Promise.all(sessions.map(item => item.callTool('show_rows', { filter: 'solo', id: 'x' })));
    expect(results[0].structuredContent).toMatchObject({ rows: [{ id: 2 }], count: 1 });
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
    const pages = await Promise.all(sessions.map(item => item.readResource('ui://stasiun-test/table')));
    expect(pages[2]).toEqual(pages[0]);
  }

  test('lists the same tools and results over HTTP JSON, HTTP SSE and stdio', async () => {
    await checkTransportParity(await Promise.all([simulatedHttp().open(), simulatedHttp({ sse: true }).open(), open(stdio())]));
  });

  test('real curl matches stdio over loopback HTTP JSON and SSE', async () => {
    await checkTransportParity(await Promise.all([open(http().endpoint), open(http({ sse: true }).endpoint), open(stdio())]));
  });

  const base = { name: 'uji', enabled: true };
  const names = ['call_count', 'filter_rows', 'plain_text', 'show_rows'];

  test('the stdio connection check executes no tool', async () => {
    const log = join(dir, 'probe.log');
    writeFileSync(log, '');
    const wrapper = join(dir, 'probe.ts');
    writeFileSync(wrapper, `process.env.MCP_TEST_LOG=${JSON.stringify(log)}; await import(${JSON.stringify(stdioEntry)});`);
    expect(await probeMcp(platform, { ...base, target: process.execPath, args: [wrapper] }, dir)).toEqual(names);
    expect(readFileSync(log, 'utf8')).toBe('');
  });

  test('the real HTTP connection check executes no tool', async () => {
    const { fixture } = http();
    expect(await probeMcp(platform, { ...base, target: fixture.url, args: [] }, dir)).toEqual(names);
    expect(fixture.server.received.filter(item => item.method === 'tools/call')).toEqual([]);
  });

  test('negotiates the version, session ID and Apps capability', async () => {
    const http = simulatedHttp();
    const { fixture } = http;
    const session = await http.open({ apps: true });
    await session.listTools();
    expect(fixture.server.received[0].params).toMatchObject({
      capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } });
    expect(fixture.server.received[1].method).toBe('notifications/initialized');
    expect(fixture.seen[2].headers).toMatchObject({ 'mcp-protocol-version': '2025-11-25', 'mcp-session-id': [...fixture.sessions][0] });
    await http.open();
    expect(fixture.server.received.filter(item => item.method === 'initialize')[1].params).toMatchObject({ capabilities: {} });
    const old = script(`process.stdin.on('data',()=>console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'1999-01-01',capabilities:{}}})))`);
    expect(await code(openMcpSession({ platform, server: old, cwd: dir }))).toBe('PROTOCOL');
  });

  test('reports a truncated SSE reply', async () => {
    const { fixture, open } = simulatedHttp({ sse: true });
    const session = await open();
    fixture.fault.truncate = true;
    expect(await code(session.callTool('show_rows', {}))).toBe('TRUNCATED');
  });

  test('renews an expired session without repeating the action', async () => {
    const { fixture, open } = simulatedHttp();
    const session = await open();
    fixture.sessions.clear();
    expect(await code(session.callTool('show_rows', { id: 'once' }))).toBe('SESSION_EXPIRED');
    expect(fixture.server.counts.once).toBeUndefined();
    expect(fixture.server.received.filter(item => item.method === 'initialize')).toHaveLength(2);
    await session.callTool('show_rows', { id: 'once' });
    expect(fixture.server.counts.once).toBe(1);
  });

  test('cancels and times out calls, then keeps working', async () => {
    for (const { open: start, fixture } of [simulatedHttp({ slowMs: 400 }), { open: () => open(stdio({ MCP_TEST_SLOW_MS: '400' })), fixture: null }]) {
      const session = await start();
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 80);
      expect(await code(session.callTool('plain_text', {}, { signal: stop.signal }))).toBe('CANCELLED');
      expect(await code(session.callTool('plain_text', {}, { timeoutMs: 80 }))).toBe('TIMEOUT');
      expect(await session.listTools()).toHaveLength(4);
      if (fixture) {
        // Cancellation notices are sent without waiting, so they may arrive after the call has already failed.
        const cancelled = () => fixture.server.received.filter(item => item.method === 'notifications/cancelled').length;
        for (let wait = 0; wait < 50 && cancelled() < 2; wait++) await new Promise(resolve => setTimeout(resolve, 40));
        expect(cancelled()).toBe(2);
      }
    }
  });

  test('rejects pending calls when the process exits or writes non-protocol output', async () => {
    const init = `const r=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
      require('readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);
      if(m.method==='initialize')r(m.id,{protocolVersion:'2025-11-25',capabilities:{tools:{}}});`;
    const dying = await open(script(init + `if(m.method==='tools/call')process.exit(3)})`));
    let closed = '';
    dying.onClose(error => { closed = error.code; });
    expect(await code(dying.callTool('a', {}))).toBe('CLOSED');
    expect(closed).toBe('CLOSED');
    expect(await code(dying.listTools())).toBe('CLOSED');
    const noisy = await open(script(init + `if(m.method==='tools/call')console.log('debug token=abc')})`));
    const error = await noisy.callTool('a', {}).catch(item => item);
    expect(error.code).toBe('PROTOCOL');
    expect(error.message).not.toContain('abc');
  });

  test('never follows redirects or exposes credentials in argv', async () => {
    const foreign = http();
    const { fixture, endpoint } = http({ token: 'rahasia-uji' });
    const spawned: string[][] = [];
    const spy = { ...platform, proc: { ...platform.proc, spawn: (...input: Parameters<typeof platform.proc.spawn>) => {
      spawned.push(input[1]);
      return platform.proc.spawn(...input);
    } } };
    const session = await openMcpSession({ platform: spy, server: endpoint, cwd: dir });
    cleanup.push(() => session.close());
    fixture.fault.redirect = foreign.fixture.url;
    const error = await session.callTool('show_rows', {}).catch(item => item);
    expect(error.code).toBe('HTTP');
    expect(error.message).not.toContain('rahasia-uji');
    expect(foreign.fixture.seen).toEqual([]);
    expect(JSON.stringify(spawned)).not.toContain('rahasia-uji');
    expect(JSON.stringify(spawned)).not.toContain([...fixture.sessions][0]);
  });

  test('parses SSE split at any point and ignores an unfinished event', () => {
    const text = 'event: a\r\ndata: {"a":\r\ndata: 1}\r\n\r\n: note\ndata:x\n\ndata: tail';
    for (let cut = 0; cut <= text.length; cut++) {
      const reader = sseReader();
      expect([...reader.push(text.slice(0, cut)), ...reader.push(text.slice(cut))]).toEqual(['{"a":\n1}', 'x']);
    }
  });
});
