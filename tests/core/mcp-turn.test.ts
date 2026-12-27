import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import { createMcpHub, type McpHub } from '../../src/core/mcp/hub.js';
import { type McpSession, openMcpSession } from '../../src/core/mcp/session.js';
import { readSnapshotHtml } from '../../src/core/mcp/snapshot.js';
import { relayServers, withAppViews } from '../../src/core/mcp/turn.js';
import type { AgentEvent, RecordedStep, StepEvent } from '../../src/core/types.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { CLIS, type FakeCall } from '../fixtures/mcp-apps/cli-events.js';
import { withFixtureCurl } from '../fixtures/mcp-apps/http.js';
import { withRelayPipes } from '../fixtures/mcp-apps/relay-platform.js';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const item of cleanup.splice(0).reverse()) await item(); });
const done: AgentEvent = { type: 'done', status: 'success' };

async function setup(transport?: 'stdio' | 'http') {
  const home = mkdtempSync('/tmp/sai-hub-');
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const host = withRelayPipes(createNodePlatform());
  const http = transport === 'http' ? withFixtureCurl(host) : null;
  const platform = http?.platform ?? host;
  platform.fs.home = async () => home;
  const hub = createMcpHub(platform, { home });
  cleanup.push(() => hub.dispose());
  const views = (stream: AsyncIterable<AgentEvent>, turn = 'turn') => withAppViews(stream, { platform, hub, owner: 'chat', turn });
  async function start() {
    const server = {
      name: 'uji', enabled: true, target: http?.url ?? process.execPath,
      args: http ? [] : [`${import.meta.dir}/../fixtures/mcp-apps/stdio.ts`],
    };
    const { servers, notes } = await relayServers(hub, [server], 'chat', home);
    const [relay] = servers;
    if (!relay || notes.length) throw new Error('Missing relay');
    // The CLI side: starts the configured command and calls tools through it.
    const cli = await openMcpSession({ platform, server: { command: relay.target, args: relay.args.map(String) }, cwd: home });
    cleanup.push(() => cli.close());
    const counts = async () => (await cli.callTool('call_count', {})).structuredContent;
    return { cli, notes, counts };
  }
  return { platform, views, start };
}

async function collect(stream: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = [];
  const steps: RecordedStep[] = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === 'step') recordAgentStep(steps, event, 0, () => `step-${steps.length}`);
  }
  return { events, steps };
}
async function* replay(events: AgentEvent[]) { yield* events; }
const views = (steps: RecordedStep[]) => steps.filter(step => step.app);

for (const [name, create] of Object.entries(CLIS)) for (const transport of ['stdio', 'http'] as const) {
  describe(`${name} via ${transport}`, () => {
    async function* turn(cli: McpSession, calls: FakeCall[]): AsyncGenerator<AgentEvent> {
      const wire = create();
      for (const call of calls) {
        yield* wire.start(call);
        if (!call.failed) await cli.callTool(call.tool, call.args, { meta: wire.meta(call.id) });
        yield* wire.end(call);
      }
      yield { type: 'text', delta: 'Selesai.' };
      yield done;
    }

    test('one call is one step with one view, and a reattached turn does not call the tool again', async () => {
      const { platform, views: wrap, start } = await setup(transport);
      const { cli, notes, counts } = await start();
      const calls = [{ id: 'c1', tool: 'plain_text', args: {} }, { id: 'c2', tool: 'show_rows', args: { id: 'a', filter: 'solo' } }];
      const { events, steps } = await collect(wrap(turn(cli, calls)));
      expect(notes).toEqual([]);
      expect(steps).toHaveLength(2);
      expect(steps.map(step => [step.key, step.state])).toEqual([['c1', 'done'], ['c2', 'done']]);
      expect(steps[0]!.app).toBeUndefined();
      expect(steps[1]!.app).toMatchObject({ server: 'uji', tool: 'show_rows', args: { id: 'a', filter: 'solo' }, result: { structuredContent: { rows: [{ id: 2 }] } } });
      expect(await readSnapshotHtml(platform, steps[1]!.app!.html!)).toContain('id="rows"');
      expect(events.at(-1)).toEqual(done);
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      expect(events.some(event => 'mcp' in event)).toBe(false);
      // The stored history carries everything needed to draw the view again.
      expect(JSON.parse(JSON.stringify(steps))).toEqual(steps);

      const wire = create();
      const again = await collect(wrap(replay([...calls.flatMap(call => [...wire.start(call), ...wire.end(call)]), done])));
      expect(again.steps.map(step => step.app)).toEqual(steps.map(step => step.app));
      expect(await counts()).toEqual({ counts: { default: 1, a: 1 } });
    });

    test('a denied or stopped call keeps its step without a view', async () => {
      const { views: wrap, start } = await setup(transport);
      const { cli, counts } = await start();
      const { steps } = await collect(wrap(turn(cli, [{ id: 'c1', tool: 'show_rows', args: {}, failed: true }])));
      expect(steps.map(step => [step.state, step.app])).toEqual([['error', undefined]]);
      const wire = create();
      const stopped = await collect(wrap(replay([...wire.start({ id: 'c2', tool: 'show_rows', args: {} }), { type: 'done', status: 'stopped' }]), 'turn-2'));
      expect(stopped.steps).toHaveLength(1);
      expect(views(stopped.steps)).toHaveLength(0);
      expect(await counts()).toEqual({ counts: {} });
    });

    test('two identical calls get their own results in order', async () => {
      const { views: wrap, start } = await setup(transport);
      const { cli, counts } = await start();
      const { steps } = await collect(wrap(turn(cli, [{ id: 'c1', tool: 'show_rows', args: { id: 'x' } }, { id: 'c2', tool: 'show_rows', args: { id: 'x' } }])));
      expect(steps.map(step => (step.app?.result as { structuredContent: { count: number } }).structuredContent.count)).toEqual([1, 2]);
      expect(await counts()).toEqual({ counts: { x: 2 } });
    });
  });
}

const step = (key: string): StepEvent => ({ type: 'step', key, kind: 'tool', state: 'done', title: 'uji: show_rows', detail: '', mcp: { server: 'uji', tool: 'show_rows', args: {} } });
const hubWith = (value: Partial<McpHub>) => value as McpHub;
const resource = { uri: 'ui://x/y', html: '<p>x</p>', csp: { connect: [], resource: [] }, border: true };

test('an unusable view ends as a safe message while the turn continues', async () => {
  const { platform } = await setup();
  const big = hubWith({ claim: async () => ({ session: 's', tool: { name: 'show_rows' }, args: {}, result: { content: ['x'.repeat(300_000)] }, resource }) as never });
  const failing = hubWith({ claim: async () => { throw new Error('rahasia internal'); } });
  const errors = [];
  for (const hub of [big, failing]) {
    const { events, steps } = await collect(withAppViews(replay([step('k'), done]), { platform, hub, owner: 'o', turn: 't' }));
    expect(events.at(-1)).toEqual(done);
    expect(steps).toHaveLength(1);
    errors.push(steps[0]!.app);
  }
  expect(errors.map(app => app?.error)).toEqual(['Hasil alat terlalu besar untuk tampilan interaktif.', 'Tampilan aplikasi tidak dapat disiapkan.']);
  expect(errors.every(app => app?.html === undefined && app?.result === undefined)).toBe(true);
});

test('a hung view does not hold the end of the turn', async () => {
  const { platform } = await setup();
  const hub = hubWith({ claim: () => new Promise(() => {}) });
  const { events } = await collect(withAppViews(replay([step('k'), done]), { platform, hub, owner: 'o', turn: 't', finishWait: 20 }));
  expect(events.at(-1)).toEqual(done);
});

test('a failed relay falls back to text only for connectors without credentials', async () => {
  const hub = hubWith({ relay: async () => { throw new Error('gagal'); } });
  const plain = { name: 'a', target: 'https://contoh.test/mcp', args: [] as string[], enabled: true };
  const secret = { name: 'b', target: '/bin/x', args: [] as string[], enabled: true, env: { TOKEN: 'rahasia' } };
  const header = { ...plain, name: 'c', headers: { Authorization: 'rahasia-header' } };
  const query = { ...plain, name: 'd', query: 'key=rahasia-query' };
  const { servers, notes } = await relayServers(hub, [plain, secret, header, query], 'o', '/w');
  expect(servers).toEqual([plain]);
  expect(notes).toHaveLength(4);
  expect(notes.join()).not.toContain('rahasia');
});
