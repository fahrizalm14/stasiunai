import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import * as agy from '../../src/core/agents/agy.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { AgentEvent } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';

interface LiveAgent {
  run: (host: Platform, opts: AgentOptions) => AsyncIterable<AgentEvent>;
}

const enabled = process.env.STASIUN_LIVE === '1';
const agents: Array<[string, LiveAgent, Partial<AgentOptions>]> = [
  ['Claude', claude, { model: 'haiku' }],
  ['Codex', codex, { model: 'gpt-6.2-sol', effort: 'low', bunPath: process.execPath }],
  ['Antigravity', agy, { model: 'gemini-4-neon-low' }],
];
const platform = createNodePlatform();

async function collect(agent: LiveAgent, host: Platform, opts: AgentOptions): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of agent.run(host, opts)) events.push(event);
  return events;
}

function answer(events: AgentEvent[]): string {
  const error = events.find(event => event.type === 'error');
  if (error) throw new Error(error.message);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
  return events.filter(event => event.type === 'text').map(event => event.delta).join('').trim();
}

for (const [name, agent, model] of agents) {
  test.skipIf(!enabled)(`${name} answers, resumes its session, and stops`, () =>
    inTemp(async cwd => {
      const opts = { ...model, cwd, permission: 'workspace-write' as const };
      const marker = randomUUID();
      const first = await collect(agent, platform, {
        ...opts, prompt: `Ingat kode ${marker} untuk giliran berikutnya. Sekarang balas tepat: pong`,
        signal: AbortSignal.timeout(180_000),
      });
      expect(answer(first)).toBe('pong');
      const sessionId = first.find(event => event.type === 'session')?.sessionId;
      expect(sessionId).toBeTruthy();

      const second = await collect(agent, platform, {
        ...opts, sessionId, prompt: 'Balas hanya dengan kode yang saya minta kamu ingat.',
        signal: AbortSignal.timeout(180_000),
      });
      expect(answer(second)).toBe(marker);
      expect(second.find(event => event.type === 'session')?.sessionId).toBe(sessionId);

      const abort = new AbortController();
      let stoppedAt: number | undefined;
      let exitedAt: number | undefined;
      const tracked = { ...platform, proc: { ...platform.proc } };
      tracked.proc.spawn = (...args) => {
        const handle = platform.proc.spawn(...args);
        handle.onExit(() => { exitedAt = performance.now(); });
        void handle.pid.then(pid => {
          expect(pid).toBeGreaterThan(0);
          stoppedAt = performance.now();
          abort.abort();
        });
        return handle;
      };
      const stopped = await collect(agent, tracked, {
        ...opts, prompt: 'Tulis cerita panjang.', signal: abort.signal,
      });
      expect(stopped.at(-1)).toEqual({ type: 'done', status: 'stopped' });
      expect(exitedAt).toBeDefined();
      expect(stoppedAt).toBeDefined();
      expect(exitedAt! - stoppedAt!).toBeLessThanOrEqual(5_000);
    }), 380_000);
}
