import { expect, test } from 'bun:test';
import { filterStrictErrors } from '../../dev/typecheck.js';

const paths = ['src/platform/', 'src/core/types.ts'];

test('keeps only errors of migrated paths, with their continuation lines', () => {
  const output = [
    'src/platform/node.ts(3,5): error TS2322: Type A.',
    '  Detail of A.',
    'src/ui/app.js(1,1): error TS7006: Parameter.',
    '  Detail of the ignored error.',
    'src/core/types.ts(9,1): error TS2304: Name.',
    'src/core/types.tsx(9,1): error TS2304: Other file.',
    '',
  ].join('\n');
  expect(filterStrictErrors(output, paths)).toEqual({
    errors: [
      'src/platform/node.ts(3,5): error TS2322: Type A.\n  Detail of A.',
      'src/core/types.ts(9,1): error TS2304: Name.',
    ],
    fatal: [],
  });
});

test('reports errors that belong to no file', () => {
  const line = "error TS5023: Unknown compiler option 'x'.";
  expect(filterStrictErrors(line, paths)).toEqual({ errors: [], fatal: [line] });
});
