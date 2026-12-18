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
