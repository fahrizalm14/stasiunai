import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { startBridge } from '../../dev/bridge.js';
import * as agy from '../../src/core/agents/agy.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { AgentEvent } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';
import { createBridgePlatform } from '../../src/platform/bridge.js';
import { memoryTransport } from '../agents/bridge-transport.js';
import { inTemp } from '../temp.js';

interface LiveAgent {
  run: (host: Platform, opts: AgentOptions) => AsyncIterable<AgentEvent>;
  attach: typeof claude.attach;
}

interface BridgeContext {
  connect: () => Platform;
  sessions: { list(): Array<{ id: string }>; dispose(): void };
  sockets: Array<{ close(): void }>;
}

// Real CLIs behind a real bridge: the UI socket closes mid-turn, a new socket replays and follows the same process.
const enabled = process.env.STASIUN_LIVE === '1';
const agents: Array<[string, LiveAgent, Partial<AgentOptions>]> = [
  ['Claude', claude, { model: 'haiku' }],
  ['Codex', codex, { model: 'gpt-6.2-sol', effort: 'low', bunPath: process.execPath }],
  ['Antigravity', agy, { model: 'gemini-4-neon-low' }],
];

async function withBridge(run: (ctx: BridgeContext) => Promise<void>) {
  const transport = memoryTransport();
  const sockets: Array<{ close(): void }> = [];
  class Socket extends transport.WebSocket {
    constructor(endpoint: string | URL) { super(endpoint); sockets.push(this); }
  }
  const { server, url, sessions } = await startBridge({ serve: options => transport.serve(options) });
  try {
    await run({ connect: () => createBridgePlatform({ url, WebSocket: Socket }), sessions, sockets });
  } finally {
    sessions.dispose();
    await server.stop(true);
  }
}

const text = (events: AgentEvent[]) => events.filter(event => event.type === 'text').map(event => event.delta).join('');

for (const [name, agent, model] of agents) {
  test.skipIf(!enabled)(`${name} turn survives a reload, replays once, and stops after adoption`, () =>
    inTemp(cwd => withBridge(async ({ connect, sessions, sockets }) => {
      const key = `live-${randomUUID()}`;
      const opts = { ...model, cwd, permission: 'workspace-write' as const, sessionKey: key };
      const first: AgentEvent[] = [];
      const run = (async () => {
        for await (const event of agent.run(connect(), { ...opts, prompt: 'Balas tepat: pong', signal: AbortSignal.timeout(180_000) })) first.push(event);
      })();
      const started = Date.now();
      while (!sessions.list().some(item => item.id === key) && Date.now() - started < 60_000) await Bun.sleep(50);
      expect(sessions.list().map(item => item.id)).toEqual([key]);
      sockets[0].close();
      await run.catch(() => {});

      // The host still owns the process, and a new socket replays from the start without a second spawn.
      const replay: AgentEvent[] = [];
      for await (const event of agent.attach(connect(), { cwd, prompt: '', sessionKey: key, fromSeq: 0, permission: 'workspace-write' })) replay.push(event);
      expect(sessions.list()).toHaveLength(1);
      expect(replay.at(-1)).toMatchObject({ type: 'done' });
      expect(replay.filter(event => event.type === 'done')).toHaveLength(1);
      expect(text(replay).trim()).toBe('pong');

      // A finished turn replays again with the same result and never starts a new process.
      const again: AgentEvent[] = [];
      for await (const event of agent.attach(connect(), { cwd, prompt: '', sessionKey: key, fromSeq: 0 })) again.push(event);
      expect(text(again).trim()).toBe('pong');
      expect(sessions.list()).toHaveLength(1);

      // Stop after adoption ends a running turn through the second socket.
      const stopKey = `live-${randomUUID()}`;
      const slow: AgentEvent[] = [];
      const slowRun = (async () => {
        for await (const event of agent.run(connect(), { ...opts, sessionKey: stopKey, prompt: 'Tulis angka 1 sampai 400, satu per baris, tanpa tambahan.', signal: AbortSignal.timeout(180_000) })) slow.push(event);
      })();
      const t0 = Date.now();
      while (!sessions.list().some(item => item.id === stopKey) && Date.now() - t0 < 60_000) await Bun.sleep(50);
      sockets.at(-1)?.close();
      await slowRun.catch(() => {});
      const controller = new AbortController();
      const adopted: AgentEvent[] = [];
      const following = (async () => {
        for await (const event of agent.attach(connect(), { cwd, prompt: '', sessionKey: stopKey, fromSeq: 0, signal: controller.signal })) adopted.push(event);
      })();
      await Bun.sleep(200);
      controller.abort();
      await following;
      expect(adopted.at(-1)).toMatchObject({ type: 'done' });
      expect(sessions.list().filter(item => item.id === stopKey)).toHaveLength(1);
    })), 150_000);
}
