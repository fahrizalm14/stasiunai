import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createMcpHub, type HubConnector } from '../../src/core/mcp/hub.js';
import { type McpSession, openMcpSession } from '../../src/core/mcp/session.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { type HttpFixtureOptions, startHttpFixture, withFixtureCurl } from '../fixtures/mcp-apps/http.js';
import { withRelayPipes } from '../fixtures/mcp-apps/relay-platform.js';

const from = { owner: 'chat-1', server: 'uji' };
const TABLE = 'ui://stasiun-test/table';
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const item of cleanup.splice(0).reverse()) await item(); });

function setup(options: HttpFixtureOptions = {}, idleMs?: number, native = false) {
  // Short base: Unix socket paths are limited to 103 bytes.
  const home = mkdtempSync('/tmp/sai-hub-');
  const node = createNodePlatform();
  const nativeFixture = native ? startHttpFixture(options) : null;
  const { fixture, url, platform } = nativeFixture
    ? { fixture: nativeFixture, url: nativeFixture.url, platform: node }
    : withFixtureCurl(withRelayPipes(node), options);
  const hub = createMcpHub(platform, { home, ...(idleMs ? { idleMs } : {}) });
  cleanup.push(() => nativeFixture?.stop(), () => hub.dispose());
  const connector = (owner = 'chat-1'): HubConnector => ({ owner, cwd: home, server: { name: 'uji', target: url, args: [], enabled: true } });
  /** Behaves like an agent CLI that starts the relay command as a stdio server. */
  async function agent(owner?: string): Promise<{ client: McpSession }> {
    const { command, args } = await hub.relay(connector(owner));
    const client = await openMcpSession({ platform, server: { command, args }, cwd: home });
    cleanup.push(() => client.close());
    return { client };
  }
  return { hub, fixture, connector, agent, home, platform };
}
const message = (work: Promise<unknown>) => work.then(() => 'resolved', (error: Error) => error.message);

describe('MCP hub', () => {
  test('relays an agent over a private socket and hides app-only tools', async () => {
    const { agent, home, fixture } = setup({}, undefined, true);
    const { client } = await agent();
    expect((await client.listTools()).map(tool => tool.name)).toEqual(['show_rows', 'plain_text', 'call_count']);
    expect(await message(client.callTool('filter_rows', {}))).toContain('-32602');
    expect((await client.callTool('plain_text', {})).content).toEqual([{ type: 'text', text: 'Teks biasa dari server uji.' }]);
    expect(statSync(join(home, '.stasiunai/run')).mode & 0o777).toBe(0o700);
    expect(fixture.server.counts).toEqual({ default: 1 });
  });

  test('one call gives one view and repeated claims never call the tool again', async () => {
    const { hub, agent, fixture } = setup();
    const { client } = await agent();
    await client.callTool('show_rows', { filter: 'solo', id: 'a' });
    await client.callTool('show_rows', { id: 'b' }, { meta: { 'claudecode/toolUseId': 'toolu_2' } });
    const claim = { ...from, key: 't1:s1', tool: 'show_rows', args: { id: 'a', filter: 'solo' } };
    const first = await hub.claim(claim);
    expect(first).toMatchObject({ args: { filter: 'solo', id: 'a' }, result: { structuredContent: { rows: [{ id: 2 }] } }, resource: { uri: TABLE } });
    expect(await hub.claim(claim)).toEqual(first);
    expect(await hub.claim({ ...claim, key: 't1:s9' })).toBeNull();
    expect(await hub.claim({ ...from, key: 't1:s2', tool: 'show_rows', args: {}, callId: 'toolu_2' })).toMatchObject({ args: { id: 'b' } });
    expect(await hub.claim({ ...claim, owner: 'chat-2' })).toBeNull();
    expect(await hub.claim({ ...from, key: 't1:s3', tool: 'plain_text', args: {} })).toBeNull();
    expect(fixture.server.counts).toEqual({ a: 1, b: 1 });
    expect(fixture.server.received.filter(item => item.method === 'initialize')).toHaveLength(1);
  });

  test('views call app-visible tools in the same session only', async () => {
    const { hub, agent, connector } = setup();
    const { client } = await agent();
    await client.callTool('show_rows', {});
    const call = await hub.claim({ ...from, key: 'k', tool: 'show_rows', args: {} });
    const session = call?.session ?? '';
    expect(await hub.call(session, 'filter_rows', { filter: 'kopi' }, 'app')).toMatchObject({ structuredContent: { rows: [{ id: 1 }] } });
    expect(await message(hub.call(session, 'call_count', {}, 'app'))).toContain('tidak boleh');
    const other = await hub.open(connector('chat-2'));
    expect(other.session).not.toBe(session);
    await hub.revoke('uji', null, 'chat-2');
    expect(await hub.touch(other.session)).toBe(false);
    expect(await hub.touch(session)).toBe(true);
    await hub.revoke('uji', connector().server.target);
    expect(await message(hub.call(session, 'filter_rows', {}, 'app'))).toContain('berakhir');
    expect(await hub.touch(other.session)).toBe(false);
    expect(await message(client.listTools())).not.toBe('resolved');
  });

  test('does not attach a result when two connectors match the same step', async () => {
    const { hub, connector, home, platform } = setup();
    for (const connectorId of ['workspace', 'global']) {
      const base = connector();
      const relay = await hub.relay({ ...base, server: { ...base.server, connectorId } });
      const client = await openMcpSession({ platform, server: relay, cwd: home });
      cleanup.push(() => client.close());
      await client.callTool('show_rows', {}, { meta: { callId: connectorId } });
    }
    const claim = { ...from, key: 'k', tool: 'show_rows', args: {} };
    expect(await hub.claim(claim)).toBeNull();
    expect(await hub.claim({ ...claim, callId: 'workspace' })).toMatchObject({ connectorId: 'workspace' });
  });

  test('accepts later and parallel agent connections on one session', async () => {
    const { agent, fixture } = setup();
    const first = await agent();
    const second = await agent();
    const [a, b] = await Promise.all([first.client.listTools(), second.client.listTools()]);
    expect(b).toEqual(a);
    first.client.close();
    second.client.close();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(await (await agent()).client.listTools()).toEqual(a);
    expect(fixture.server.received.filter(item => item.method === 'initialize')).toHaveLength(1);
  });

  test('closes idle sessions and removes their socket', async () => {
    const { hub, agent, home, fixture, connector } = setup({}, 700, true);
    const { client } = await agent();
    await client.listTools();
    client.close();
    const { session } = await hub.open(connector('x'));
    // `touch` counts as use, so poll the socket instead.
    for (let wait = 0; wait < 100 && (fixture.sessions.size || readdirSync(join(home, '.stasiunai/run')).length); wait++) {
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    expect(await hub.touch(session)).toBe(false);
    expect(readdirSync(join(home, '.stasiunai/run'))).toEqual([]);
    expect(fixture.sessions.size).toBe(0);
  });
});
