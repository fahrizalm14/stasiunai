import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import * as agy from '../../src/core/agents/agy.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import type { AgentEvent, StepEvent } from '../../src/core/agents/common.js';
import type { StreamState } from '../../src/core/agents/stream-state.js';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import { pendingQuestionRanges, questionRanges } from '../../src/core/questions.js';
import type { AgentId, RecordedStep, StepInfo } from '../../src/core/types.js';
import type { ChatMessage } from '../../src/ui/state.js';
import { applyTurnOutcome } from '../../src/ui/turn-outcome.js';
import { must } from '../platform/mock.js';

interface Adapter {
  parseLine: typeof claude.parseLine;
}

const adapters: Record<AgentId, Adapter> = { agy, claude, codex };
const agentIds: AgentId[] = ['agy', 'claude', 'codex'];
const samples = new URL('../../docs/reference/cli-samples/', import.meta.url);
const fixtures = await readdir(samples);
const parse = (adapter: Adapter, records: unknown[]): AgentEvent[] => {
  const state: StreamState = {};
  return records.flatMap(record => adapter.parseLine(JSON.stringify(record), state));
};
const isStep = (event: AgentEvent): event is StepEvent => event.type === 'step';
const answer = (events: AgentEvent[]) => events.filter(event => event.type === 'text').map(event => event.delta).join('');

const prCommands: Record<AgentId, (command: string, output: string, success: boolean) => unknown[]> = {
  claude: (command, output, success) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'pr', name: 'Bash', input: { command } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'pr', is_error: !success,
      content: [{ type: 'text', text: output }] }] } },
  ],
  codex: (command, output, success) => [{ type: 'item.completed', item: { id: 'pr', type: 'command_execution',
    command, status: 'completed', exit_code: success ? 0 : 1, aggregated_output: output } }],
  agy: (command, output, success) => [{ event: 'step_update', step_update: { step_index: 1, step_type: 'command',
    state: success ? 'DONE' : 'ERROR', tool_info: { name: 'run_command', parameters: { CommandLine: command } },
    output, exit_code: success ? 0 : 1 } }],
};

for (const agent of agentIds) {
  test(`${agent} records a PR only from a successful create command with its GitHub URL`, () => {
    const url = 'https://github.com/example/project/pull/265';
    const recorded = (command: string, output: string, success = true) =>
      parse(adapters[agent], prCommands[agent](command, output, success)).filter(isStep)
        .flatMap(event => event.info?.createdPullRequest ? [event.info.createdPullRequest] : []);
    expect(recorded("/bin/zsh -lc 'cd /repo && gh pr create --fill'", `\n${url}\n`)).toEqual([url]);
    expect(recorded('gh pr create --fill', url, false)).toEqual([]);
    expect(recorded('gh pr create --dry-run', url)).toEqual([]);
    expect(recorded('gh pr create\nprintf URL', url)).toEqual([]);
    expect(recorded('echo gh pr create', url)).toEqual([]);
    expect(recorded('gh pr create --fill', `Pull request already exists:\n${url}`)).toEqual([]);
    expect(recorded('gh pr create --fill', `See ${url} for details`)).toEqual([]);
  });
}

const questionChunks: Record<AgentId, (first: string, last: string) => unknown[]> = {
  claude: (first, last) => [first, last].map(text => ({
    type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  })),
  codex: (first, last) => [first, first + last].map((text, index) => ({
    type: index === 0 ? 'item.updated' : 'item.completed', item: { type: 'agent_message', id: 'answer', text },
  })),
  agy: (first, last) => [first, last].map(text_delta => ({
    event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1, text_delta },
  })),
};

for (const agent of agentIds) {
  const adapter = adapters[agent];
  test(`${agent} streams a question with indented fences and multi mode after the options`, () => {
    const fence = '`'.repeat(3);
    const first = `  ${fence}stasiunai-qu`;
    const last = `estion\r\nFitur?\r\n- Chat\r\n- Export\r\nMode: multi\r\n---\r\nLanjut?\r\n- Ya\r\n  ${fence}`;
    const events = parse(adapter, questionChunks[agent](first, last));
    const text = answer(events);
    expect(events[0]?.type === 'text' ? events[0].delta : undefined).toBe(first);
    expect(pendingQuestionRanges(first)).toEqual([[0, first.length]]);
    expect(text).toBe(first + last);
    expect(pendingQuestionRanges(text)).toEqual([]);
    expect(questionRanges(text)).toEqual([[0, text.length]]);
    const message: ChatMessage = { id: 'm1', role: 'assistant', createdAt: 0, text, status: 'done' };
    applyTurnOutcome(message, { agent });
    expect(message.question).toMatchObject({ status: 'pending', items: [
      { prompt: 'Fitur?', options: ['Chat', 'Export'], multi: true },
      { prompt: 'Lanjut?', options: ['Ya'] },
    ] });
  });
}

for (const agent of agentIds) {
  const adapter = adapters[agent];
  describe(agent, () => {
    for (const file of fixtures.filter(name => name.startsWith(agent + '-') && name.endsWith('.jsonl'))) {
      test(`parses ${file}`, async () => {
        const source = await readFile(new URL(file, samples), 'utf8');
        const state: StreamState = {};
        const events = source.split(/\r?\n/).flatMap(line => adapter.parseLine(line, state));
        expect(events.every(event => ['session', 'text', 'step', 'usage', 'limit', 'info', 'error', 'denied', 'done'].includes(event.type)))
          .toBe(true);
        const text = answer(events);
        const session = events.find(event => event.type === 'session')?.sessionId;
        if (/-turn[12]\.jsonl$/.test(file)) {
          expect(session).toBeTruthy();
          expect(events.filter(event => event.type === 'session')).toHaveLength(1);
          expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
          expect(events.find(event => event.type === 'usage')?.outputTokens).toBeGreaterThan(0);
          if (file.endsWith('turn1.jsonl')) expect(text.trim()).toBe('pong');
          else expect(text).toContain('pong');
        } else {
          const meta = JSON.parse(await readFile(new URL(file.replace('.jsonl', '.meta.json'), samples), 'utf8')) as { code: number };
          const deniedCommand = file === 'agy-ls.jsonl';
          const hasFailed = meta.code !== 0 || deniedCommand;
          expect(events.at(-1)).toEqual({ type: 'done', status: hasFailed ? 'error' : 'success' });
          expect(events.some(event => event.type === 'error')).toBe(hasFailed);
          if (file.endsWith('-background.jsonl')) {
            expect(session).toBeTruthy();
            expect(events.some(event => event.type === 'step' && event.background && event.state === 'running')).toBe(true);
            expect(events.some(event => event.type === 'step' && event.background && event.state === 'done')).toBe(true);
            expect(events.some(event => event.type === 'step' && event.title === 'Aktivitas agen')).toBe(false);
          } else if (file.endsWith('invalid-model.jsonl')) {
            expect(text).toBe('');
            expect(events.find(event => event.type === 'error')?.message).toMatch(/model/i);
          } else {
            const kind = agent === 'codex' || file.endsWith('ls.jsonl') ? 'command' : 'file';
            const action = events.findLast((event): event is StepEvent => event.type === 'step' && event.kind === kind);
            expect(action?.state).toBe(deniedCommand ? 'error' : 'done');
            if (deniedCommand) expect(action?.detail).toContain('denied permission');
          }
        }
      });
    }

    test('unknown and malformed input', () => {
      const unknown = { event: 'new_event', type: 'new_event' };
      expect(parse(adapter, [unknown])).toEqual([{
        type: 'step', kind: 'tool', title: 'Aktivitas agen',
        detail: JSON.stringify(unknown), state: 'done',
      }]);
      for (const line of ['', 'not a record', 'null', '[]', '42']) {
        expect(adapter.parseLine(line, {})).toEqual([]);
      }
    });
  });
}

test('Claude task lifecycle notes never become chat rows', () => {
  const notes = [
    { type: 'system', subtype: 'task_progress', task_id: 't1', tool_use_id: 'tool-1',
      description: 'Running cd /repo && ls', usage: { total_tokens: 10, duration_ms: 20 }, last_tool_name: 'Bash' },
    { type: 'system', subtype: 'task_updated', task_id: 't1', patch: { status: 'completed' } },
    { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1' }] },
  ];
  expect(parse(claude, notes)).toEqual([]);
});

test('Claude startup hook and plugin notes never become chat rows', () => {
  const notes = [
    { type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_name: 'SessionStart:startup', hook_event: 'SessionStart' },
    { type: 'system', subtype: 'hook_progress', hook_id: 'h1', output: 'loading' },
    { type: 'system', subtype: 'hook_response', hook_id: 'h1', exit_code: 0 },
    { type: 'system', subtype: 'plugin_install', name: 'example' },
  ];
  expect(parse(claude, notes)).toEqual([]);
});

test('Claude partial text, tool-result pairing, quota window and usage', () => {
  const events = parse(claude, [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { text: 'po' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { text: 'ng' } } },
    { type: 'assistant', message: { id: 'm1', content: [
      { type: 'text', text: 'pong' },
      { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'notes.txt' } },
      { type: 'thinking', thinking: 'Read notes' },
    ] } },
    { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 't1', content: 'notes.txt' },
      { type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'denied' },
    ] } },
    { type: 'rate_limit_event', rate_limit_info: {
      rateLimitType: 'seven_day', unifiedWindows: {
        seven_day: { status: 'allowed', utilization: 0.95, resetsAt: 1_800_000_000 },
      },
    } },
    { type: 'result', result: 'pong', usage: { input_tokens: 2, output_tokens: 4 } },
  ]);
  expect(events.filter(event => event.type === 'text').map(event => event.delta)).toEqual(['po', 'ng']);
  expect(events.filter(isStep).map(event => [event.kind, event.state]))
    .toEqual([['command', 'running'], ['file', 'running'], ['thinking', 'done'], ['command', 'done'], ['file', 'error']]);
  expect(events).toContainEqual({
    type: 'limit',
    agent: 'claude',
    status: 'allowed',
    resetsAt: new Date(1_800_000_000_000).toISOString(),
    utilization: 0.95,
    windows: {
      seven_day: {
        utilization: 0.95,
        resetsAt: new Date(1_800_000_000_000).toISOString(),
        status: 'allowed',
      },
    },
  });
  expect(events).toContainEqual({ type: 'usage', inputTokens: 2, outputTokens: 4 });
});

test('Claude error result produces an error and terminal status', () => {
  const events = parse(claude, [
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Unknown model'] },
  ]);
  expect(events.map(event => event.type)).toEqual(['error', 'done']);
  expect(events[0]?.type === 'error' ? events[0].message : undefined).toContain('Unknown model');
  expect(events[1]?.type === 'done' ? events[1].status : undefined).toBe('error');
});

test('Codex item snapshots, reasoning, commands, files and plan', () => {
  const events = parse(codex, [
    { type: 'item.started', item: { type: 'agent_message', id: 'm1', text: 'po' } },
    { type: 'item.updated', item: { type: 'agent_message', id: 'm1', text: 'pong' } },
    { type: 'item.completed', item: { type: 'agent_message', id: 'm1', text: 'pong' } },
    { type: 'item.started', item: { type: 'command_execution', command: 'ls', status: 'in_progress' } },
    { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'notes.txt', kind: 'add' }] } },
    { type: 'item.completed', item: { type: 'reasoning', text: 'Check notes' } },
    { type: 'item.completed', item: { type: 'todo_list', items: [{ text: 'Read notes', completed: true }] } },
  ]);
  expect(events.filter(event => event.type === 'text').map(event => event.delta)).toEqual(['po', 'ng']);
  expect(events.filter(isStep).map(event => [event.kind, event.state]))
    .toEqual([['command', 'running'], ['file', 'done'], ['thinking', 'done'], ['plan', 'running']]);
});

test('Codex tool_call items become named tool rows instead of raw JSON', () => {
  const events = parse(codex, [
    // The empty `exec` wrapper repeats the command shown next to it, so only a failed one gets a row.
    { type: 'item.completed', item: { id: 'item_3', type: 'tool_call', tool: 'exec' } },
    { type: 'item.completed', item: { id: 'item_4', type: 'tool_call', tool: 'exec', status: 'failed', error: 'gagal' } },
    { type: 'item.completed', item: { id: 'item_5', type: 'tool_call' } },
  ]);
  expect(events.filter(isStep).map(event => [event.kind, event.title, event.detail, event.state]))
    .toEqual([['tool', 'exec', 'gagal', 'error'], ['tool', 'Alat', '', 'done']]);
});

interface TextPlanCase {
  agent: AgentId;
  expectedKeys: [string, string];
  identities: [string | number, string | number];
  parse: (state: StreamState, stage: string, identity: string | number | undefined, text: string) => AgentEvent[];
}

const textPlanCases: TextPlanCase[] = [
  {
    agent: 'codex',
    expectedKeys: ['plan-a', 'plan-b'],
    identities: ['plan-a', 'plan-b'],
    parse: (state, stage, identity, text) => codex.parseLine(JSON.stringify({
      type: `item.${stage}`, item: { type: 'plan', id: identity, text },
    }), state),
  },
  {
    agent: 'agy',
    expectedKeys: ['11', '12'],
    identities: [11, 12],
    parse: (state, stage, identity, text) => agy.parseLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: identity, step_type: 'plan', state: stage === 'started' ? 'ACTIVE' : 'DONE', text,
      },
    }), state),
  },
];

for (const { agent, expectedKeys, identities, parse: parsePlan } of textPlanCases) {
  test(`${agent} overlapping text plan steps keep separate identities, positions and offsets`, () => {
    const state: StreamState = {};
    const steps: RecordedStep[] = [];
    let nextId = 0;
    const apply = (stage: string, slot: 0 | 1, offset: number) => {
      const events = parsePlan(state, stage, identities[slot], `Rencana ${slot === 0 ? 'A' : 'B'}`);
      expect(events).toHaveLength(1);
      const step = must(events[0], 'plan event');
      expect(step).toMatchObject({
        type: 'step', kind: 'plan', title: 'Rencana', detail: `Rencana ${slot === 0 ? 'A' : 'B'}`,
        key: expectedKeys[slot],
      });
      if (isStep(step)) recordAgentStep(steps, step, offset, () => `step-${nextId++}`);
    };
    const snapshot = () => steps.map(({ id, key, state: stepState, detail, textOffset }) => ({
      id, key, state: stepState, detail, textOffset,
    }));

    apply('started', 0, 4);
    expect(snapshot()).toEqual([
      { id: 'step-0', key: expectedKeys[0], state: 'running', detail: 'Rencana A', textOffset: 4 },
    ]);
    apply('started', 1, 9);
    expect(snapshot()).toEqual([
      { id: 'step-0', key: expectedKeys[0], state: 'running', detail: 'Rencana A', textOffset: 4 },
      { id: 'step-1', key: expectedKeys[1], state: 'running', detail: 'Rencana B', textOffset: 9 },
    ]);
    apply('completed', 0, 14);
    expect(snapshot()).toEqual([
      { id: 'step-0', key: expectedKeys[0], state: 'done', detail: 'Rencana A', textOffset: 4 },
      { id: 'step-1', key: expectedKeys[1], state: 'running', detail: 'Rencana B', textOffset: 9 },
    ]);
    apply('completed', 1, 19);
    expect(snapshot()).toEqual([
      { id: 'step-0', key: expectedKeys[0], state: 'done', detail: 'Rencana A', textOffset: 4 },
      { id: 'step-1', key: expectedKeys[1], state: 'done', detail: 'Rencana B', textOffset: 9 },
    ]);
  });

  test(`${agent} text plans without an identity keep the legacy positional fallback`, () => {
    const state: StreamState = {};
    const steps: RecordedStep[] = [];
    let nextId = 0;
    const feed = (stage: string, offset: number) => {
      const events = parsePlan(state, stage, undefined, 'Rencana tanpa ID');
      expect(events).toHaveLength(1);
      const step = must(events[0], 'plan event');
      expect(isStep(step) ? step.key : undefined).toBeUndefined();
      if (isStep(step)) recordAgentStep(steps, step, offset, () => `legacy-${nextId++}`);
    };
    feed('started', 2);
    feed('completed', 20);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      id: 'legacy-0', kind: 'plan', title: 'Rencana', detail: 'Rencana tanpa ID', state: 'done', textOffset: 2,
    });
    expect(steps[0]?.key).toBeUndefined();
  });
}

test('structured checklist updates keep merging and stay keyless in Codex and Antigravity', () => {
  const run = (adapter: Adapter, inputs: Array<[Record<string, unknown>, number]>) => {
    const steps: RecordedStep[] = [];
    const state: StreamState = {};
    let nextId = 0;
    for (const [input, offset] of inputs) {
      const events = adapter.parseLine(JSON.stringify(input), state);
      expect(events).toHaveLength(1);
      const event = must(events[0], 'checklist event');
      expect(event).toMatchObject({ type: 'step', kind: 'plan', info: { op: 'todo' } });
      expect(isStep(event) ? event.key : undefined).toBeUndefined();
      if (isStep(event)) recordAgentStep(steps, event, offset, () => `checklist-${nextId++}`);
    }
    return steps.map(step => [step.id, step.state, step.textOffset, step.info?.todos?.[0]?.text]);
  };
  const codexInput = (text: string) => ({
    type: 'item.completed', item: { type: 'todo_list', id: 'todo-1', items: [{ text, completed: false }] },
  });
  const agyInput = (text: string) => ({
    event: 'step_update',
    step_update: {
      step_type: 'tool_call', tool_name: 'plan', step_index: 4, state: 'ACTIVE',
      tool_info: { parameters: { todos: [{ text }] } },
    },
  });
  expect(run(codex, [[codexInput('Satu'), 3], [codexInput('Dua'), 30]]))
    .toEqual([['checklist-0', 'running', 3, 'Dua']]);
  expect(run(agy, [[agyInput('Satu'), 13], [agyInput('Dua'), 40]]))
    .toEqual([['checklist-0', 'running', 13, 'Dua']]);
});

test('Codex quota errors are classified and duplicate failures are suppressed', () => {
  const message = 'Usage limit reached';
  const events = parse(codex, [{ type: 'error', message }, { type: 'turn.failed', error: { message } }]);
  expect(events.map(event => event.type)).toEqual(['limit', 'error', 'done']);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
});

test('Codex separates messages without separating chunks of the same message', () => {
  const item = (stage: string, id: string, text: string) => ({ type: `item.${stage}`, item: { type: 'agent_message', id, text } });
  expect(answer(parse(codex, [
    item('completed', 'commentary', '4721.'),
    item('started', 'answer', ''),
    item('updated', 'answer', 'Saya'),
    item('updated', 'answer', 'Saya ingat.'),
    item('completed', 'answer', 'Saya ingat.'),
    item('completed', 'postscript', '\nSelesai.'),
  ]))).toBe('4721.\nSaya ingat.\nSelesai.');
});

test('Codex marks an answer even when the phase only arrives on the completed snapshot', () => {
  const records = [
    { type: 'item.completed', item: { type: 'agent_message', id: 'comment', phase: 'commentary', text: 'Memeriksa.' } },
    { type: 'item.updated', item: { type: 'agent_message', id: 'answer', text: 'Selesai.' } },
    { type: 'item.completed', item: { type: 'agent_message', id: 'answer', phase: 'final_answer', text: 'Selesai.' } },
  ];
  const events = parse(codex, records);
  expect(answer(events)).toBe('Memeriksa.\nSelesai.');
  expect(events.at(-1)).toEqual({ type: 'text', delta: '', answerOffset: 'Memeriksa.'.length });
});

test('Antigravity uses turn usage and handles tool steps and quota failures', () => {
  const events = parse(agy, [
    { event: 'step_update', step_update: { step_type: 'tool_call', tool_name: 'run_command', state: 'ACTIVE',
      tool_info: { parameters: { CommandLine: 'ls' } } } },
    { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'write_to_file', state: 'DONE',
      tool_info: { parameters: { TargetFile: 'notes.txt' } } } },
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'pong',
      usage: { input_tokens: 4, output_tokens: 5 } } },
    { event: 'result', result: { status: 'SUCCESS', response: 'pong', num_turns: 2,
      usage: { input_tokens: 90, output_tokens: 50 } } },
  ]);
  expect(events.map(event => event.type)).toEqual(['step', 'step', 'text', 'usage', 'done']);
  expect(events[0]).toMatchObject({ kind: 'command', state: 'running', detail: 'ls' });
  expect(events[1]).toMatchObject({ kind: 'file', state: 'done', detail: 'notes.txt' });
  expect(events[3]).toEqual({ type: 'usage', inputTokens: 4, outputTokens: 5, contextTokens: 4 });
  const partialUsage = parse(agy, [
    { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1,
      usage: { input_tokens: 10, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0 } } },
    { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 2,
      usage: { input_tokens: 20, output_tokens: 2, cache_read_tokens: 5 } } },
    { event: 'result', result: { status: 'SUCCESS', num_turns: 2 } },
  ]).find(event => event.type === 'usage');
  expect(partialUsage).toEqual({
    type: 'usage', inputTokens: 35, outputTokens: 3, cacheReadTokens: 5, contextTokens: 25,
  });
  expect(parse(agy, [{ event: 'result', result: { status: 'RESOURCE_EXHAUSTED' } }])
    .map(event => event.type)).toEqual(['limit', 'error', 'done']);
});

test('Antigravity keeps context unknown when only an earlier response reports usage', () => {
  const records = [
    { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1,
      usage: { input_tokens: 12_000, output_tokens: 300 } } },
    { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 4, text_delta: 'Selesai.' } },
    { event: 'result', result: { status: 'SUCCESS', num_turns: 1,
      usage: { input_tokens: 42_000, output_tokens: 500 } } },
  ];
  expect(parse(agy, records).find(event => event.type === 'usage'))
    .toEqual({ type: 'usage', inputTokens: 42_000, outputTokens: 500 });
});

test('Claude real streaming samples emit the complete answer exactly once', async () => {
  for (const scenario of ['read', 'ls', 'edit']) {
    const source = await readFile(new URL(`claude-${scenario}.jsonl`, samples), 'utf8');
    const records = source.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const expected = records.find(record => record.type === 'result')?.result as string | undefined;
    expect(expected).toBeTruthy();
    expect(answer(parse(claude, records))).toBe(expected ?? '');
    if (scenario === 'ls') {
      expect(records.some(record => {
        const event = record.event as { delta?: { type?: string }; index?: number } | undefined;
        return event?.delta?.type === 'text_delta' && event.index === 1;
      })).toBe(true);
    }
  }
});

test('Claude preserves multiple text blocks after thinking in the same message', () => {
  const stream = (event: Record<string, unknown>) => ({ type: 'stream_event', event });
  const snapshot = (uuid: string, text: string) => ({ type: 'assistant', uuid, message: { id: 'm', content: [{ type: 'text', text }] } });
  expect(answer(parse(claude, [
    stream({ type: 'message_start', message: { id: 'm' } }),
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'pong' } }),
    snapshot('first', 'pong'),
    snapshot('first', 'pong'),
    stream({ type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } }),
    snapshot('second', 'pong'),
    { type: 'result', result: 'pongpong' },
  ]))).toBe('pongpong');
});

test('Codex deduplicates repeated string errors and retains distinct messages', () => {
  const events = parse(codex, [
    { type: 'error', error: 'first message' },
    { type: 'error', error: 'second message' },
    { type: 'turn.failed', error: 'second message' },
  ]);
  expect(events.filter(event => event.type === 'error').map(event => event.message))
    .toEqual(['first message', 'second message']);
  expect(events.at(-1)).toEqual({ type: 'done', status: 'error' });
});

test('all three adapters report full token usage including cache write, cache read, and thinking', async () => {
  const readUsage = async (adapter: Adapter, file: string) => {
    const source = await readFile(new URL(file, samples), 'utf8');
    const state: StreamState = {};
    return source.split(/\r?\n/).flatMap(line => adapter.parseLine(line, state)).find(event => event.type === 'usage');
  };
  expect(await readUsage(claude, 'claude-turn1.jsonl')).toEqual({
    type: 'usage',
    inputTokens: 40085,
    outputTokens: 4,
    cacheWriteTokens: 20784,
    cacheReadTokens: 19299,
    contextTokens: 40085,
    contextWindow: 1000000,
  });
  const claudeEdit = must(await readUsage(claude, 'claude-edit.jsonl'), 'claude edit usage');
  expect(claudeEdit.inputTokens).toBeGreaterThan(must(claudeEdit.contextTokens, 'contextTokens'));
  expect(claudeEdit.contextWindow).toBe(1000000);
  expect(await readUsage(codex, 'codex-turn1.jsonl')).toEqual({
    type: 'usage',
    inputTokens: 17339,
    outputTokens: 5,
    cacheWriteTokens: 0,
    cacheReadTokens: 11520,
  });
  expect(await readUsage(agy, 'agy-turn1.jsonl')).toEqual({
    type: 'usage',
    inputTokens: 14043,
    outputTokens: 27,
    cacheReadTokens: 0,
    thinkingTokens: 25,
    contextTokens: 14043,
  });
  expect(await readUsage(agy, 'agy-turn2.jsonl')).toEqual({
    type: 'usage',
    inputTokens: 14281,
    outputTokens: 62,
    cacheReadTokens: 11847,
    thinkingTokens: 48,
    contextTokens: 14281,
  });
  const agyEdit = await readUsage(agy, 'agy-edit.jsonl');
  expect(agyEdit).toMatchObject({
    inputTokens: 41208,
    cacheReadTokens: 11195,
    contextTokens: 14011,
  });
});

test('adapters normalize permission refusals into denied events', async () => {
  const { parseLine: agyLine } = await import('../../src/core/agents/agy.js');
  const { parseLine: claudeLine } = await import('../../src/core/agents/claude.js');
  const { parseLine: codexLine } = await import('../../src/core/agents/codex.js');
  const source = await readFile(new URL('agy-ls.jsonl', samples), 'utf8');
  const agyEvents = source.split(/\r?\n/).flatMap(line => agyLine(line, {}));
  expect(agyEvents.filter(event => event.type === 'denied')).toEqual([{ type: 'denied', tool: 'Bash', write: false }]);

  const claude = claudeLine(JSON.stringify({
    type: 'result', subtype: 'success', result: 'Tidak bisa menulis.', session_id: 's1',
    permission_denials: [{ tool_name: 'Write', tool_use_id: 'tu1', tool_input: { file_path: '/p/a.md' } }],
  }), {});
  expect(claude.find(event => event.type === 'denied')).toEqual({ type: 'denied', tool: 'Write', write: true, path: '/p/a.md', key: 'tu1' });

  const failedPatch = JSON.stringify({ type: 'item.completed', item: {
    id: 'i1', type: 'file_change', status: 'failed', changes: [{ path: '/p/a.md', kind: 'add' }],
  } });
  expect(codexLine(failedPatch, { readOnly: true }).find(event => event.type === 'denied'))
    .toMatchObject({ tool: 'file_change', write: true, path: '/p/a.md' });
  expect(codexLine(failedPatch, {}).some(event => event.type === 'denied')).toBe(false);
});

test('Plan denials survive command failures and Claude permission notifications', () => {
  const state = { readOnly: true };
  const denial = { tool_name: 'Write', tool_use_id: 'write-1', tool_input: { file_path: '/p/test.txt' } };
  const notice = claude.parseLine(JSON.stringify({ type: 'system', subtype: 'permission_denied', ...denial }), state);
  expect(notice).toEqual([{ type: 'denied', tool: 'Write', write: true, path: '/p/test.txt', key: 'write-1' }]);
  const result = claude.parseLine(JSON.stringify({ type: 'result', permission_denials: [denial] }), state);
  expect(result.some(event => event.type === 'denied')).toBe(false);

  const command = { id: 'cmd-1', type: 'command_execution', command: 'touch test.txt', exit_code: 1 };
  const feed = (aggregated_output: string) => codex.parseLine(JSON.stringify({
    type: 'item.completed', item: { ...command, aggregated_output },
  }), { readOnly: true });
  expect(feed('touch: test.txt: Read-only file system')).toMatchObject([
    { type: 'step', kind: 'command', key: 'cmd-1', state: 'error' },
    { type: 'denied', write: true, key: 'cmd-1' },
  ]);
  for (const output of [
    'touch: test.txt: Operation not permitted',
    'mkdir: cannot create directory test: Permission denied',
    'sh: cannot create test.txt: Permission denied',
  ]) {
    expect(feed(output).at(-1)).toMatchObject({ type: 'denied', write: true, key: 'cmd-1' });
  }
  for (const output of [
    'touch: test.txt: No such file or directory',
    'cat: private.txt: Permission denied',
    'curl: network access denied',
  ]) {
    expect(feed(output).some(event => event.type === 'denied')).toBe(false);
  }
});

test('Antigravity holds done while queued stdin input is pending and emits input step on the next user_input', () => {
  const state: StreamState = { pendingInput: [{ id: 'q-agy-1', text: 'Tambahan' }] };
  const feed = (record: Record<string, unknown>) => agy.parseLine(JSON.stringify(record), state);
  expect(feed({ event: 'step_update', step_update: { step_index: 0, step_type: 'user_input', state: 'DONE' } })).toEqual([]);
  expect(feed({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'Pertama.' } }))
    .toEqual([{ type: 'text', delta: 'Pertama.' }]);
  const firstResult = feed({ event: 'result', result: { status: 'SUCCESS', response: 'Pertama.' } });
  expect(firstResult.some(event => event.type === 'done')).toBe(false);

  expect(feed({ event: 'step_update', step_update: { step_index: 2, step_type: 'user_input', state: 'DONE' } }))
    .toEqual([{ type: 'step', kind: 'input', title: 'Pesan tambahan', detail: 'Tambahan', state: 'done', info: { inputId: 'q-agy-1' } as StepInfo, key: '2' }]);
  expect(feed({ event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', text_delta: 'Kedua.' } }))
    .toEqual([{ type: 'text', delta: '\n\nKedua.' }]);
  expect(feed({ event: 'result', result: { status: 'SUCCESS', response: 'Kedua.' } }).at(-1))
    .toEqual({ type: 'done', status: 'success' });
});

test('Claude shows a streaming tool call as running before its complete record, without duplicates', () => {
  const stream = (event: Record<string, unknown>) => ({ type: 'stream_event', event });
  const events = parse(claude, [
    stream({ type: 'message_start', message: { id: 'm1' } }),
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't9', name: 'Edit', input: {} } }),
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file' } }),
    { type: 'assistant', message: { id: 'm1', content: [
      { type: 'tool_use', id: 't9', name: 'Edit', input: { file_path: 'a.md', old_string: 'x', new_string: 'y' } },
    ] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: 'ok' }] } },
  ]);
  const steps = events.filter(isStep);
  expect(steps.map(step => [step.kind, step.state, step.key])).toEqual([
    ['file', 'running', 't9'],
    ['file', 'running', 't9'],
    ['file', 'done', 't9'],
  ]);
  expect(steps[0]?.detail).toBe('');
  expect(steps[1]?.info).toMatchObject({ op: 'edit', path: 'a.md', added: 1, removed: 1 });
});

test('Claude reasoning shows a running marker that the complete (often empty) thinking block closes', () => {
  const stream = (event: Record<string, unknown>) => ({ type: 'stream_event', event });
  const steps = parse(claude, [
    stream({ type: 'message_start', message: { id: 'm2' } }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'thinking', thinking: '', signature: 'x' }] } },
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } }),
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'thinking', thinking: 'Pikir dulu' }] } },
  ]).filter(isStep);
  expect(steps.map(step => [step.kind, step.title, step.state, step.detail])).toEqual([
    ['thinking', 'Penalaran', 'running', ''],
    ['thinking', 'Penalaran', 'done', ''],
    ['thinking', 'Penalaran', 'running', ''],
    ['thinking', 'Penalaran', 'done', 'Pikir dulu'],
  ]);
  expect(steps[0]?.key).toBe(steps[1]?.key);
  expect(steps[2]?.key).toBe(steps[3]?.key);
  expect(steps[0]?.key).not.toBe(steps[2]?.key);
});

test('Claude recorded sample finishes each tool call and thinking block exactly once', async () => {
  const source = await readFile(new URL('claude-edit.jsonl', samples), 'utf8');
  const state: StreamState = {};
  const steps = source.split(/\r?\n/).flatMap(line => claude.parseLine(line, state)).filter(isStep);
  const keyed = steps.filter(step => step.key);
  const finished = keyed.filter(step => step.state !== 'running').map(step => step.key);
  expect(new Set(finished).size).toBe(finished.length);
  expect(finished.length).toBeGreaterThan(0);
  for (const key of new Set(finished)) {
    const states = keyed.filter(step => step.key === key).map(step => step.state);
    expect(states[0]).toBe('running');
  }
});

test('agy recorded samples map tool steps to Work Block titles, kinds and file info', async () => {
  const readSteps = async (file: string) => {
    const source = await readFile(new URL(file, samples), 'utf8');
    const state: StreamState = {};
    return source.split(/\r?\n/).flatMap(line => agy.parseLine(line, state)).filter(isStep);
  };
  const edit = await readSteps('agy-edit.jsonl');
  expect(edit.filter(step => step.state === 'done').map(step => [step.kind, step.title, step.info?.op]))
    .toEqual([['file', 'Write', 'create'], ['file', 'Read', 'read'], ['file', 'Edit', 'edit']]);
  expect(edit.find(step => step.title === 'Edit' && step.state === 'done')?.info?.path).toMatch(/input\.txt$/);
  const ls = await readSteps('agy-ls.jsonl');
  expect(ls.find(step => step.kind === 'command')?.title).toBe('Bash');
});

test('Antigravity child conversation results never change the parent turn', () => {
  const state: StreamState = {};
  const feed = (record: Record<string, unknown>) => agy.parseLine(JSON.stringify(record), state);
  feed({ event: 'init', conversation_id: 'parent' });
  feed({ event: 'step_update', step_update: { step_type: 'subagent', step_index: 1, state: 'ACTIVE',
    subagent_info: { subagents: [{ role: 'Peneliti', conversation_id: 'child' }] } } });
  const childResult = feed({ event: 'result', result: { conversation_id: 'child', status: 'SUCCESS', response: 'anak' } });
  expect(childResult.map(event => event.type)).toEqual(['step']);
  expect(childResult[0]).toMatchObject({ key: '1', detail: expect.stringContaining('anak') });
  expect(feed({ event: 'error', conversation_id: 'stranger', error: { message: 'asing' } })).toEqual([]);
  expect(feed({ event: 'result', result: { conversation_id: 'stranger', status: 'SUCCESS', response: 'asing' } })).toEqual([]);
  const parentResult = feed({ event: 'result', result: { conversation_id: 'parent', status: 'SUCCESS', response: 'utama' } });
  expect(answer(parentResult)).toBe('utama');
  expect(parentResult.filter(event => event.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);
  expect(parentResult.some(event => event.type === 'session')).toBe(false);
  expect(state.sessionId).toBe('parent');
});

test('Antigravity keeps each subagent output separate within one parent step', () => {
  const state: StreamState = {};
  const feed = (record: Record<string, unknown>) => agy.parseLine(JSON.stringify(record), state);
  feed({ event: 'init', conversation_id: 'parent' });
  feed({ event: 'step_update', step_update: { step_type: 'subagent', step_index: 1, state: 'ACTIVE',
    subagent_info: { subagents: [
      { role: 'Peneliti', conversation_id: 'A' },
      { role: 'Peneliti', conversation_id: 'B' },
    ] } } });
  const text = (conversation: string, delta: string) => feed({ event: 'step_update', step_update: { step_type: 'agent_response',
    conversation_id: conversation, step_index: 1, text_delta: delta } }).filter(isStep);
  text('A', 'A1');
  const lastB = text('B', 'B1');
  expect(lastB[0]).toMatchObject({ key: '1' });
  expect(lastB[0]?.detail).toContain('Peneliti 1:\nA1\n\nPeneliti 2:\nB1');
  const lastA = text('A', 'A2');
  expect(lastA[0]?.detail).toContain('Peneliti 1:\nA1A2\n\nPeneliti 2:\nB1');
  // A later snapshot that only mentions A must not erase B's output.
  const snapshot = feed({ event: 'step_update', step_update: { step_type: 'subagent', step_index: 1, state: 'ACTIVE',
    subagent_info: { subagents: [{ role: 'Peneliti', result: 'selesai', conversation_id: 'A' }] } } }).filter(isStep);
  expect(snapshot[0]?.key).toBe('1');
  expect(snapshot[0]?.detail).toContain('Peneliti 2:\nB1');
  expect(snapshot[0]?.detail).toContain('Peneliti 1:\nA1A2');
});

test('Antigravity updates one checklist from a structured call and a JSON result', () => {
  const pending = { content: 'Periksa kode', status: 'pending' };
  const updates = parse(agy, [
    { event: 'init', conversation_id: 'plan-session' },
    { event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'ACTIVE',
      tool_info: { name: 'write_todos', parameters: { Todos: [pending] } } } },
    { event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'DONE',
      tool_info: { name: 'write_todos', parameters: { Todos: [pending] },
        output: JSON.stringify({ todos: [{ ...pending, status: 'completed' }] }) } } },
  ]).filter(isStep);
  const steps: RecordedStep[] = [];
  recordAgentStep(steps, must(updates[0], 'first update'), 0, () => 'first');
  expect(steps[0]?.info?.todos?.[0]?.status).toBe('pending');
  recordAgentStep(steps, must(updates[1], 'second update'), 10, () => 'second');
  expect(JSON.parse(JSON.stringify(steps))).toMatchObject([
    { id: 'first', textOffset: 0, info: { todos: [{ text: 'Periksa kode', status: 'completed' }] } },
  ]);
  expect(steps).toHaveLength(1);
});

test('Claude automatic compaction becomes one readable step without raw metadata', () => {
  const record = { type: 'system', subtype: 'compact_boundary', uuid: 'c1', session_id: 's',
    compact_metadata: { trigger: 'auto', pre_tokens: 370_699, post_tokens: 6_634 } };
  expect(parse(claude, [record])).toEqual([{
    type: 'step', kind: 'tool', title: 'Konteks dipadatkan', detail: '370.699 menjadi 6.634 token', state: 'done', key: 'c1',
  }]);
  const withoutMeta = parse(claude, [{ ...record, compact_metadata: undefined }])[0];
  expect(withoutMeta?.type === 'step' ? withoutMeta.detail : undefined).toBe('');
});

test('unexpected stream-json fields do not interrupt any adapter or replace its answer', () => {
  const cases: Array<[Adapter, unknown[], Record<string, unknown>]> = [
    [claude, [
      { type: 'system', subtype: { toString: null } },
      { type: 'assistant', message: { content: [null, { type: 'text', text: ['ignored'] }] } },
    ], { type: 'result', result: 'jawaban' }],
    [codex, [
      { type: 'item.completed', item: { type: 'collab_tool_call', receiver_thread_ids: 42, agents_states: { worker: null } } },
      { type: 'item.completed', item: { type: 'agent_message', text: { unexpected: true } } },
      { type: 'item.completed', item: { type: 'agent_message', id: 'answer', text: 'jawaban' } },
    ], { type: 'turn.completed', usage: 'unexpected' }],
    [agy, [
      { event: 'step_update', step_update: { step_index: 3, step_type: 'tool_call', tool_info: { name: 'update_steps',
        parameters: { steps: [null, { text: 'Periksa', status: { toString: null } }] } } } },
      { event: 'step_update', step_update: { step_type: 'command', tool_info: { arguments: { WaitMsBeforeAsync: { toString: null } } } } },
    ], { event: 'result', result: { status: 'SUCCESS', response: 'jawaban' } }],
  ];
  for (const [adapter, records, result] of cases) {
    const events = parse(adapter, [42, null, ...records, result]);
    expect(events.filter(e => e.type === 'error' || e.type === 'done')).toEqual([{ type: 'done', status: 'success' }]);
    expect(answer(events)).toBe('jawaban');
  }
});
