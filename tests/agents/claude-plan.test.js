import { expect, test } from 'bun:test';
import * as claude from '../../src/core/agents/claude.js';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import { collectPlanSteps, parsePlanItems } from '../../src/ui/panel-plan.js';

const toolUse = (id, name, input) => ({
  type: 'assistant', uuid: id, message: { id: 'm-' + id, content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (id, content = 'Task updated', is_error = false, tool_use_result) => ({
  type: 'user', uuid: 'r-' + id, tool_use_result, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] },
});

function run(records, state = {}) {
  const steps = [];
  let n = 0;
  for (const record of records) {
    for (const event of claude.parseLine(JSON.stringify(record), state)) {
      if (event.type === 'step') recordAgentStep(steps, event, 0, () => 's' + n++);
    }
  }
  return steps;
}

test('TaskCreate/TaskUpdate fold into one checklist plan step', () => {
  const steps = run([
    toolUse('a', 'TaskCreate', { subject: 'Baca kode' }), toolResult('a', 'Task #7 created successfully: Baca kode'),
    toolUse('b', 'TaskCreate', { subject: 'Tulis tes' }), toolResult('b', '', false, { task: { id: '42' } }),
    toolUse('c', 'TaskUpdate', { taskId: '7', status: 'completed' }), { ...toolResult('c'), isReplay: true },
    toolUse('d', 'TaskUpdate', { taskId: '42', status: 'in_progress' }), toolResult('d'),
  ]);
  const plans = collectPlanSteps({ messages: [{ steps }] });
  expect(plans).toHaveLength(1);
  expect(plans[0].info.todos).toEqual([
    { taskId: '7', text: 'Baca kode', status: 'completed' },
    { taskId: '42', text: 'Tulis tes', status: 'in_progress' },
  ]);
  expect(parsePlanItems(plans[0].info.todos).map(item => item.status)).toEqual(['done', 'running']);
});

test('TodoWrite result does not overwrite the checklist', () => {
  const steps = run([
    toolUse('t', 'TodoWrite', { todos: [{ content: 'Langkah satu', status: 'in_progress' }] }), toolResult('t'),
  ]);
  expect(steps).toHaveLength(1);
  expect(steps[0].info.todos).toEqual([{ text: 'Langkah satu', status: 'in_progress' }]);
  expect(steps[0].detail).toContain('Langkah satu');
});

test('ExitPlanMode keeps the Markdown plan as detail', () => {
  const steps = run([toolUse('p', 'ExitPlanMode', { plan: '# Rencana\n- satu' }), toolResult('p')]);
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ kind: 'plan', title: 'Rencana mode baca', detail: '# Rencana\n- satu' });
});

test('a resumed checklist keeps its task IDs, ignores failed updates, and clears the last task', () => {
  const state = {
    resumedSessionId: 'claude-42',
    planTasks: new Map([['42', { taskId: '42', text: 'Tes', status: 'pending' }]]),
  };
  const failed = run([
    toolUse('a', 'TaskUpdate', { taskId: '42', status: 'completed' }), toolResult('a', 'Gagal', true),
  ], state);
  expect(failed.map(event => event.kind)).toEqual(['tool']);
  expect(state.planTasks.get('42').status).toBe('pending');
  const updated = run([
    toolUse('b', 'TaskUpdate', { taskId: '42', status: 'completed' }), toolResult('b'),
  ], state);
  expect(updated[0].info).toMatchObject({ planSessionId: 'claude-42', todos: [{ taskId: '42', status: 'completed' }] });
  const deleted = run([
    toolUse('c', 'TaskUpdate', { taskId: '42', status: 'deleted' }), toolResult('c'),
  ], state);
  expect(deleted[0].info.todos).toEqual([]);
});

test('a replay after reload keeps the plan from earlier turns of the resumed Claude session', async () => {
  const { attachAgent } = await import('../../src/core/agents/common.js');
  const lines = [
    toolUse('u', 'TaskUpdate', { taskId: '7', status: 'completed' }), toolResult('u'),
    toolUse('c', 'TaskCreate', { subject: 'Tulis tes' }), toolResult('c', 'Task #8 created successfully: Tulis tes'),
  ].map(record => JSON.stringify(record));
  const replayOf = state => ({
    sessions: { attach: () => ({
      attached: Promise.resolve({ truncated: false }),
      onOutput: (channel, listener) => { if (channel === 'stdout') for (const line of lines) listener(line + '\n'); },
      onExit: listener => listener(0, null), onError: () => {}, kill: async () => {}, write: async () => {}, end: async () => {},
    }) },
    state,
  });
  const plans = async opts => {
    const found = [];
    for await (const event of attachAgent(replayOf(), { sessionKey: 'q1', ...opts }, 'claude', claude.parseLine)) {
      if (event.type === 'step' && event.info?.op === 'todo') found.push(event.info.todos);
    }
    return found.at(-1);
  };
  const carried = [{ taskId: '7', text: 'Baca kode', status: 'in_progress' }];
  // Without the carried tasks the update to task 7 is dropped; with them the plan matches the live turn.
  expect(await plans({ sessionId: 's-1', planTasks: carried })).toEqual([
    { taskId: '7', text: 'Baca kode', status: 'completed' },
    { taskId: '8', text: 'Tulis tes', status: 'pending' },
  ]);
  expect(await plans({})).toEqual([{ taskId: '8', text: 'Tulis tes', status: 'pending' }]);
});
