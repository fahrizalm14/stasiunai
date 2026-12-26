import { expect, test } from 'bun:test';
import process from 'node:process';
import * as agy from '../../src/core/agents/agy.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import { APP_NOTE } from '../../src/core/memory/prefix.js';
import { answerPrompt, readQuestion } from '../../src/core/questions.js';
import type { AgentOptions } from '../../src/core/agents/common.js';
import type { AgentEvent } from '../../src/core/types.js';
import type { Platform } from '../../src/platform/contract.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { must } from '../platform/mock.js';
import { inTemp } from '../temp.js';

interface LiveAgent {
  run: (host: Platform, opts: AgentOptions) => AsyncIterable<AgentEvent>;
}

// Opt-in: checks that each real CLI follows the end-of-turn question format and continues the same session.
const enabled = process.env.STASIUN_LIVE === '1';
const agents: Array<[string, LiveAgent, Partial<AgentOptions>]> = [
  ['Claude', claude, { model: 'haiku' }],
  ['Codex', codex, { model: 'gpt-6.2-sol', effort: 'low', bunPath: process.execPath }],
  ['Antigravity', agy, { model: 'gemini-4-neon-low' }],
];
const platform = createNodePlatform();

async function collect(agent: LiveAgent, opts: AgentOptions) {
  const events: AgentEvent[] = [];
  for await (const event of agent.run(platform, { ...opts, signal: AbortSignal.timeout(180_000) })) events.push(event);
  return { events, text: events.filter(event => event.type === 'text').map(event => event.delta).join('') };
}

for (const [name, agent, model] of agents) {
  test.skipIf(!enabled)(`${name} asks a structured question and continues after the answer`, () => inTemp(async cwd => {
    const opts = { ...model, cwd, permission: 'read-only' as const };
    const first = await collect(agent, {
      ...opts, prompt: `${APP_NOTE}\n\n---\nSebelum membuat apa pun, tanyakan warna favorit saya dengan opsi Merah dan Biru.`,
    });
    const question = must(readQuestion(first.text), 'question');
    expect(question.options).toEqual(['Merah', 'Biru']);
    const sessionId = first.events.find(event => event.type === 'session')?.sessionId;
    const second = await collect(agent, { ...opts, sessionId, prompt: `${answerPrompt(question.prompt, 'Biru')}\nBalas satu kata: warna pilihan saya.` });
    expect(second.text.toLowerCase()).toContain('biru');
  }), 400_000);
}
