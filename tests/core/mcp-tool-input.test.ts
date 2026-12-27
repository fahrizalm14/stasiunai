import { expect, test } from 'bun:test';
import { inputFields, readInput } from '../../src/core/mcp/tool-input.js';

const schema = {
  type: 'object', required: ['id', 'count'],
  properties: {
    id: { type: 'string', title: 'ID', minLength: 2 }, count: { type: 'integer', minimum: 1, maximum: 5 },
    ratio: { type: ['number', 'null'] }, exact: { type: 'boolean' }, kind: { enum: ['a', 2] }, tags: { type: 'array' }, size: { type: 'integer', default: 3 },
  },
};

test('fields describe the input schema', () => {
  expect(inputFields(schema).map(({ name, label, type, required, initial }) => [name, label, type, required, initial])).toEqual([
    ['id', 'ID', 'text', true, ''], ['count', 'count', 'integer', true, ''], ['ratio', 'ratio', 'number', false, ''],
    ['exact', 'exact', 'boolean', false, ''], ['kind', 'kind', 'choice', false, ''], ['tags', 'tags', 'json', false, ''], ['size', 'size', 'integer', false, '3'],
  ]);
  expect(inputFields(undefined)).toEqual([]);
  expect(() => inputFields({ required: ['hidden'], properties: {} })).toThrow('tidak dapat diisi');
});

test('answers become typed arguments and empty optional fields are left out', () => {
  expect(readInput(schema, { id: 'ab', count: '2', ratio: '0.5', exact: 'false', kind: '2', tags: '["x"]', size: ' ' }))
    .toEqual({ id: 'ab', count: 2, ratio: 0.5, exact: false, kind: 2, tags: ['x'] });
});

test('invalid answers are named before anything runs', () => {
  const base = { id: 'ab', count: '2' };
  for (const [answers, reason] of [
    [{ count: '2' }, 'ID: wajib diisi.'], [{ ...base, id: 'a' }, 'minimal 2 karakter'], [{ ...base, count: '1.5' }, 'bilangan bulat'],
    [{ ...base, count: '9' }, 'maksimal 5'], [{ ...base, kind: 'z' }, 'pilih salah satu'], [{ ...base, tags: '{' }, 'JSON yang valid'], [{ ...base, tags: '{}' }, 'daftar JSON'],
  ] as const) expect(() => readInput(schema, answers)).toThrow(reason);
});
