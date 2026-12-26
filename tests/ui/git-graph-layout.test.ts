import { expect, test } from 'bun:test';
import { layoutGraph } from '../../src/ui/git-graph-layout.js';

const c = (hash: string, ...parents: string[]) => ({ hash, parents });

test('a linear history stays on one lane', () => {
  const { rows, maxCols } = layoutGraph([c('a', 'b'), c('b', 'c'), c('c')]);
  expect(rows.map(r => r.col)).toEqual([0, 0, 0]);
  expect(maxCols).toBe(1);
  expect(rows[0].curves).toEqual([]);
  expect(rows[2].through).toEqual([{ from: [0, 0], to: [0, 0.5], lane: 0 }]);
});

test('a merge opens a second lane and links it into the merge node', () => {
  // m merges f (second parent) into m's first parent p.
  const { rows, maxCols } = layoutGraph([c('m', 'p', 'f'), c('f', 'p'), c('p')]);
  expect(rows[0].col).toBe(0);
  expect(rows[0].curves).toContainEqual({ from: [0, 0.5], to: [1, 1], lane: 1 });
  expect(rows[1].col).toBe(1);
  // f's line converges into p on lane 0 when p is reached.
  expect(rows[1].curves).toContainEqual({ from: [1, 0.5], to: [0, 1], lane: 0 });
  expect(rows[2].col).toBe(0);
  // The link was already drawn in f's row, so p has no incoming curve of its own.
  expect(rows[2].curves).toEqual([]);
  expect(maxCols).toBe(2);
});

test('a root commit that is not referenced by any child still gets a lane', () => {
  const { rows } = layoutGraph([c('x')]);
  expect(rows).toHaveLength(1);
  expect(rows[0].col).toBe(0);
  expect(rows[0].curves).toEqual([]);
});

test('empty input gives an empty layout', () => {
  expect(layoutGraph([])).toEqual({ rows: [], maxCols: 1 });
});
