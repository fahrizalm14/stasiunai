import { expect, test } from 'bun:test';
import { parseLine as claude } from '../../src/core/agents/claude.js';
import { parseLine as agy } from '../../src/core/agents/agy.js';
import { interactiveProtocol } from '../../src/core/agents/interactive-protocols.js';
import type { StreamState } from '../../src/core/agents/stream-state.js';
import type { AgentEvent, StepEvent } from '../../src/core/types.js';

const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const text = (events: AgentEvent[]) => events.filter(event => event.type === 'text').map(event => event.delta).join('');
const isStep = (event: AgentEvent): event is StepEvent => event.type === 'step';

test('Claude follow-up answers start a new paragraph and close their tool steps', () => {
  const state: StreamState = {};
  const feed = (record: Record<string, unknown>) => claude(JSON.stringify(record), state);
  let answer = text(feed(delta('DIMULAI')));
  feed({ type: 'result', subtype: 'success', result: 'DIMULAI' });
  state.backgroundOnly = true;
  expect(feed({ type: 'user', isReplay: true, message: { content: '<task-notification>selesai</task-notification>' } })).toEqual([]);
  const started = feed({ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/w/a' } }] } });
  expect(started.at(-1)).toMatchObject({ key: 'r1', state: 'running' });
  expect(feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'isi' }] } }))
    .toMatchObject([{ key: 'r1', state: 'done' }]);
  answer += text([...feed(delta('Hasil')), ...feed(delta(' satu'))]);
  feed({ type: 'result', subtype: 'success', result: 'Hasil satu' });
  answer += text(feed(delta('Hasil dua')));
  expect(answer).toBe('DIMULAI\n\nHasil satu\n\nHasil dua');
});

test('Claude text after a tool call starts a new paragraph, while blocks of one message stay together', () => {
  const state: StreamState = {};
  const feed = (event: Record<string, unknown>) => claude(JSON.stringify({ type: 'stream_event', event }), state);
  const events = [{ type: 'message_start', message: { id: 'm1' } }, delta('Mulai').event, delta(' kerja.').event,
    { type: 'message_start', message: { id: 'm2' } }, delta('Selesai').event, delta('.').event].flatMap(feed);
  expect(text(events)).toBe('Mulai kerja.\n\nSelesai.');
});

test('Claude control acknowledgements never become chat rows', () => {
  expect(claude(JSON.stringify({ type: 'control_response', response: { subtype: 'success' } }), {})).toEqual([]);
});

test('agy stream update_steps becomes a checklist instead of a tool row', () => {
  const parse = (parameters: Record<string, unknown>) => agy(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'tool',
    tool_name: 'update_steps', tool_info: { name: 'update_steps', parameters } } }), {});
  const events = parse({ steps: [{ title: 'Satu', status: 'done' }, { title: 'Dua', status: 'in_progress' }] }).filter(isStep);
  expect(events.map(event => event.kind)).toEqual(['plan']);
  expect(events[0]?.info?.todos?.map(item => item.text)).toEqual(['Satu', 'Dua']);
});

function acp() {
  const events: AgentEvent[] = [];
  const client = interactiveProtocol({ agent: 'agy', cwd: '/w', prompt: 'x', permission: 'edit' }, () => {},
    event => events.push(event), event => { if (event) events.push(event); });
  client.start();
  client.receive({ id: 'init', result: { protocolVersion: 1 } });
  client.receive({ id: 'open', result: { sessionId: 's' } });
  return { events, update: (update: Record<string, unknown>) => client.receive({ method: 'session/update', params: { sessionId: 's', update } }) };
}

test('ACP update_steps publishes one checklist per change', () => {
  const { events, update } = acp();
  const call = (sessionUpdate: string, status: string, steps: Array<{ title: string; status: string }>) =>
    update({ sessionUpdate, toolCallId: 'p', name: 'update_steps', title: 'Run update_steps', status, rawInput: { steps } });
  call('tool_call', 'pending', [{ title: 'Satu', status: 'in_progress' }]);
  call('tool_call_update', 'completed', [{ title: 'Satu', status: 'in_progress' }]);
  call('tool_call_update', 'completed', [{ title: 'Satu', status: 'done' }]);
  const steps = events.filter(isStep);
  expect(steps.map(event => event.kind)).toEqual(['plan', 'plan']);
});

test('ACP marks a command as background only after its wait elapsed while the agent moved on', async () => {
  const { events, update } = acp();
  const command = (id: string, wait: number, status?: string) => update({ sessionUpdate: status ? 'tool_call_update' : 'tool_call', toolCallId: id, name: 'run_command',
    kind: 'execute', title: 'Run', status: status ?? 'in_progress', rawInput: { CommandLine: 'sleep 9', WaitMsBeforeAsync: wait } });
  const say = (value: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
  command('slow', 20);
  command('long', 60_000);
  say('a');
  expect(events.filter(isStep).some(event => event.background)).toBe(false);
  await Bun.sleep(30);
  say('b');
  command('slow', 20, 'completed');
  command('long', 60_000, 'completed');
  const steps = events.filter(isStep);
  expect(steps.filter(event => event.key === 'slow').map(event => [event.state, Boolean(event.background)]))
    .toEqual([['running', false], ['running', true], ['done', true]]);
  expect(steps.filter(event => event.key === 'long').some(event => event.background)).toBe(false);
});
