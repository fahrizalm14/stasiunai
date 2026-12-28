import { expect, test } from 'bun:test';
import { readPlanBlocks } from '../../src/core/plans.js';
import { must } from '../platform/mock.js';

test('an interrupted checklist retains complete streamed lines and advances when closed', () => {
  const partial = '```stasiunai-plan\n- [x] Baca\n- [~] Kerjakan\n- [ ] Bel';
  const first = readPlanBlocks(partial, 0, true);
  expect(first.position).toBe(0);
  expect(must(first.todos, 'first todos').map(item => [item.text, item.status])).toEqual([
    ['Baca', 'completed'], ['Kerjakan', 'in_progress'],
  ]);
  const complete = readPlanBlocks(partial + 'um\n```', first.position, true);
  expect(must(complete.todos, 'complete todos').map(item => item.text)).toEqual(['Baca', 'Kerjakan', 'Belum']);
  expect(complete.position).toBeGreaterThan(0);
});

test('a partial update in the same chunk preserves the tail until the block closes', () => {
  const first = '```stasiunai-plan\n- [~] A\n- [ ] B\n- [ ] C\n```\n';
  const update = first + '```stasiunai-plan\n- [x] A\n';
  const partial = readPlanBlocks(update, 0, true);
  const partialTodos = must(partial.todos, 'partial todos');
  expect(partialTodos.map(item => item.text)).toEqual(['A', 'B', 'C']);
  expect(partialTodos[0]?.status).toBe('completed');
  const closed = readPlanBlocks(update + '```', partial.position, true, partial.todos);
  expect(closed.todos).toEqual([{ text: 'A', status: 'completed' }]);
});

test('a reordered checklist replaces the old order only once complete', () => {
  const previous = readPlanBlocks('```stasiunai-plan\n- [ ] A\n- [ ] B\n```').todos;
  const update = '```stasiunai-plan\n- [~] B\n';
  expect(readPlanBlocks(update, 0, true, previous).todos).toBeUndefined();
  const closed = readPlanBlocks(update + '- [ ] A\n```', 0, true, previous);
  expect(must(closed.todos, 'closed todos').map(item => item.text)).toEqual(['B', 'A']);
});

test('accepts longer, indented and adjacent fences without skipping the last update', () => {
  const first = '  ~~~~ Stasiunai-Plan\r\n1. [~] Baca\r\n  ~~~~';
  const last = '````stasiunai-plan\n* [✓] Baca\n  ````';
  const text = first + last + '\nJawaban akhir.';
  const plan = readPlanBlocks(text);
  expect(plan.todos).toEqual([{ text: 'Baca', status: 'completed' }]);
  expect(plan.ranges.map(([start, end]) => text.slice(start, end))).toEqual([first.trimStart(), last]);
  expect(readPlanBlocks(text, readPlanBlocks(first).position).todos).toEqual(plan.todos);
});

test('recovers from a missing fence and preserves the following answer', () => {
  const block = '~~~stasiunai-plan\n- [x] Baca\n';
  const text = block + '\nJawaban akhir.\n\n~~~js\nconst answer = 1;\n~~~';
  expect(readPlanBlocks(text, 0, true)).toMatchObject({
    position: block.length + 1,
    todos: [{ text: 'Baca', status: 'completed' }],
    ranges: [[0, block.length + 1]],
  });
  expect(readPlanBlocks('~~~stasiunai-plan-document\n# Rencana\n~~~').ranges).toEqual([]);
});

test('hides invalid lines inside an explicitly closed plan without inventing task statuses', () => {
  const block = '~~~stasiunai-plan\nIni rencananya.\n- [x] Baca\n~~~';
  const plan = readPlanBlocks(block + '\nJawaban akhir.', 0, true);
  expect(plan.todos).toBeUndefined();
  expect(plan.ranges).toEqual([[0, block.length]]);
});

test('compact plan updates are atomic across chunks and preserve other steps', () => {
  const initial = '```stasiunai-plan\n- [~] A\n- [ ] B\n- [ ] C\n```\n';
  const previous = must(readPlanBlocks(initial).todos, 'initial');
  const delta = '```stasiunai-plan\n@1x 2~\n```';
  const partial = readPlanBlocks(delta.slice(0, -1), 0, true, previous);
  expect(partial.todos).toBeUndefined();
  expect(partial.position).toBe(0);
  const updated = readPlanBlocks(delta, 0, true, previous);
  expect(updated.ranges).toEqual([[0, delta.length]]);
  expect(updated.todos).toEqual([{ text: 'A', status: 'completed' }, { text: 'B', status: 'in_progress' }, previous[2]]);
  expect(previous[0].status).toBe('in_progress');
  expect(readPlanBlocks(initial + delta).todos).toEqual(updated.todos);
  for (const invalid of ['@1x 4~', '@1x 1_', '@0x', '@2?', '@1x\n@2~']) {
    expect(readPlanBlocks(initial + delta.replace('@1x 2~', invalid)).todos).toEqual(previous);
  }
});

test('a status line written without its fence is hidden and applied', () => {
  const list = '```stasiunai-plan\n- [~] A\n- [ ] B\n```\n';
  const text = `${list}Selesai A.\n\n@1x 2~\n\nLanjut.`;
  const plan = readPlanBlocks(text);
  expect(must(plan.todos, 'todos').map(item => item.status)).toEqual(['completed', 'in_progress']);
  expect(plan.ranges.map(([start, end]) => text.slice(start, end))).toEqual([list.trimEnd(), '@1x 2~\n']);
  // Without a known list the line is still hidden, but no status is invented.
  expect(readPlanBlocks('@1x 2x 3x 4x 5~')).toMatchObject({ todos: undefined, ranges: [[0, 15]] });
});

test('a growing status line stays hidden and is applied only once complete', () => {
  const previous = [{ text: 'A', status: 'in_progress' as const }, { text: 'B', status: 'pending' as const }];
  for (const part of ['@', '@1', '@1x', '@1x ', '@1x 2', '@1x 2~']) {
    const plan = readPlanBlocks(`Teks\n${part}`, 0, true, previous);
    expect(plan).toMatchObject({ position: 0, todos: undefined });
    expect(plan.ranges).toEqual([[5, 5 + part.length]]);
  }
  expect(readPlanBlocks('Teks\n@1x 2~', 0, true, previous, true).todos?.map(item => item.status)).toEqual(['completed', 'in_progress']);
});

test('ordinary text that looks like a status line stays visible', () => {
  for (const text of ['@2x', '@1x 2~ selesai', 'Pakai @1x 2x', '```text\n@1x 2x\n```', '@budi 1x']) {
    expect(readPlanBlocks(text)).toMatchObject({ todos: undefined, ranges: [] });
  }
});
