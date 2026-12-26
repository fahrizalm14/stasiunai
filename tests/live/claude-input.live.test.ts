import { expect, test } from 'bun:test';
import process from 'node:process';
import * as claude from '../../src/core/agents/claude.js';
import type { AgentEvent } from '../../src/core/types.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';

// Opt-in: a message added while Claude Code runs a tool is read in the same turn, without stopping it.
const enabled = process.env.STASIUN_LIVE === '1';
const platform = createNodePlatform();

test.skipIf(!enabled)('Claude reads a message added during a running turn and answers it in that turn', () => inTemp(async cwd => {
  const events: AgentEvent[] = [];
  const state: { send: ((text: string, id: string) => boolean) | null } = { send: null };
  let added = false;
  for await (const event of claude.run(platform, {
    cwd, model: 'haiku', permission: 'read-only', signal: AbortSignal.timeout(180_000),
    prompt: 'Baca daftar file di folder ini dengan alat (Glob atau LS), lalu jawab singkat "selesai".',
    onInput: fn => { state.send = fn; },
  })) {
    events.push(event);
    if (!added && event.type === 'step' && event.kind !== 'thinking' && state.send) {
      added = state.send('Tambahan: di jawaban akhir, tulis juga kata PISANG.', 'live-1');
    }
  }
  const text = events.filter(event => event.type === 'text').map(event => event.delta).join('');
  expect(added).toBe(true);
  expect(events.filter(event => event.type === 'step' && event.kind === 'input'))
    .toMatchObject([{ detail: 'Tambahan: di jawaban akhir, tulis juga kata PISANG.', info: { inputId: 'live-1' } }]);
  expect(text).toContain('PISANG');
  expect(events.filter(event => event.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);
}), 200_000);
