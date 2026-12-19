import { expect, test } from 'bun:test';
import { readPlanBlocks } from '../../src/core/plans.js';

test('an interrupted checklist retains complete streamed lines and advances when closed', () => {
  const partial = '```stasiunai-plan\n- [x] Baca\n- [~] Kerjakan\n- [ ] Bel';
  const first = readPlanBlocks(partial, 0, true);
  expect(first.position).toBe(0);
  expect(first.todos.map(item => [item.text, item.status])).toEqual([
    ['Baca', 'completed'], ['Kerjakan', 'in_progress'],
  ]);
  const complete = readPlanBlocks(partial + 'um\n```', first.position, true);
  expect(complete.todos.map(item => item.text)).toEqual(['Baca', 'Kerjakan', 'Belum']);
  expect(complete.position).toBeGreaterThan(0);
});

test('a partial update in the same chunk preserves the tail until the block closes', () => {
  const first = '```stasiunai-plan\n- [~] A\n- [ ] B\n- [ ] C\n```\n';
  const update = first + '```stasiunai-plan\n- [x] A\n';
  const partial = readPlanBlocks(update, 0, true);
  expect(partial.todos.map(item => item.text)).toEqual(['A', 'B', 'C']);
  expect(partial.todos[0].status).toBe('completed');
  const closed = readPlanBlocks(update + '```', partial.position, true, partial.todos);
  expect(closed.todos).toEqual([{ text: 'A', status: 'completed' }]);
});

test('a reordered checklist replaces the old order only once complete', () => {
  const previous = readPlanBlocks('```stasiunai-plan\n- [ ] A\n- [ ] B\n```').todos;
  const update = '```stasiunai-plan\n- [~] B\n';
  expect(readPlanBlocks(update, 0, true, previous).todos).toBeUndefined();
  const closed = readPlanBlocks(update + '- [ ] A\n```', 0, true, previous);
  expect(closed.todos.map(item => item.text)).toEqual(['B', 'A']);
});
