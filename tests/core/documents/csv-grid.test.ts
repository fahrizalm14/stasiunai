import { describe, expect, test } from 'bun:test';
import { documentKindForPath, containerProblem, isBinaryDocumentKind } from '../../../src/core/documents/document-kinds.js';
import { parseDelimited, serializeDelimited, decodeDelimitedBytes, encodeDelimitedText } from '../../../src/core/documents/csv.js';
import { createGridModel } from '../../../src/core/documents/grid-model.js';
import { getArtifactKind } from '../../../src/core/artifacts.js';
import { SAMPLE_CSV, SAMPLE_TSV } from '../../fixtures/documents/generate.js';
import { fixtureBytes } from './libs.js';

describe('document classification', () => {
  test('every extension in scope maps to its editor; other files stay in the text editor', () => {
    expect(['a.csv', 'b.TSV', 'c.xlsx', 'd.xls', 'e.docx', 'f.pptx', 'g.PDF'].map(documentKindForPath))
      .toEqual(['csv', 'tsv', 'xlsx', 'xls', 'docx', 'pptx', 'pdf']);
    for (const path of ['index.js', 'README.md', 'notes.txt', 'data.json', '.csv', 'x.docm', 'Makefile']) {
      expect(documentKindForPath(path)).toBeNull();
    }
    expect(isBinaryDocumentKind('csv')).toBe(false);
    expect(isBinaryDocumentKind('pptx')).toBe(true);
  });

  test('container sniffing explains encrypted, mislabelled, and corrupt files', async () => {
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]);
    expect(containerProblem('docx', ole)).toMatch(/terenkripsi/);
    expect(containerProblem('xlsx', new TextEncoder().encode('bukan zip'))).toMatch(/rusak/);
    expect(containerProblem('xls', await fixtureBytes('sample.xlsx'))).toMatch(/sebenarnya berformat \.xlsx/);
    expect(containerProblem('pdf', new TextEncoder().encode('hello'))).toMatch(/rusak/);
    expect(containerProblem('pdf', await fixtureBytes('sample.pdf'))).toBeNull();
    expect(containerProblem('xls', await fixtureBytes('sample.xls'))).toBeNull();
  });

  test('artifact registry keeps CSV and PDF registered (they get the editor action)', () => {
    expect(getArtifactKind('/p/data.csv')).toBe('text');
    expect(getArtifactKind('/p/doc.pdf')).toBe('pdf');
  });
});

describe('CSV/TSV parsing', () => {
  test('handles empty cells, quotes, delimiters and newlines inside cells, and Unicode', () => {
    const doc = parseDelimited(SAMPLE_CSV);
    expect(doc.delimiter).toBe(',');
    expect(doc.lineEnding).toBe('\r\n');
    expect(doc.rows[1]).toEqual(['Budi', 'Jakarta', 'Suka kopi, teh', '10']);
    expect(doc.rows[2]).toEqual(['Siti "Ana"', 'Bandung', 'Baris satu\nBaris dua', '3']);
    expect(doc.rows[3]).toEqual(['Ändrë', 'Surabaya', '', '25']);
    expect(doc.rows[4][2]).toBe('emoji 🎉');
  });

  test('unchanged files round-trip byte-for-byte (BOM, semicolons, CRLF, no trailing newline)', () => {
    for (const text of [SAMPLE_CSV, SAMPLE_TSV, '\uFEFFa;b\r\n1;"x;y"', 'a,b\nc,d', '"",""\n', '']) {
      const kind = text === SAMPLE_TSV ? 'tsv' : 'csv';
      expect(serializeDelimited(parseDelimited(text, { kind }))).toBe(text);
    }
    expect(parseDelimited('a;b;c\n1;2;3').delimiter).toBe(';');
    const bytes = new TextEncoder().encode('\uFEFFa,b\n');
    expect(encodeDelimitedText(decodeDelimitedBytes(bytes))).toEqual(bytes);
  });

  test('new values that need quoting are quoted with the file delimiter', () => {
    const doc = parseDelimited('a\tb\n', { kind: 'tsv' });
    doc.rows[0][0] = 'tab\there';
    doc.rows[0][1] = 'quote "x"';
    expect(serializeDelimited(doc)).toBe('"tab\there"\t"quote ""x"""\n');
  });
});

describe('grid model', () => {
  test('sorting and filtering are view-only; edits land on the right source row', () => {
    const grid = createGridModel(SAMPLE_CSV);
    grid.setSort({ column: 3, direction: 'desc' });
    expect(grid.viewRows()).toEqual([3, 1, 4, 2]);
    grid.setFilter('bandung');
    const [row] = grid.viewRows();
    expect(row).toBe(2);
    grid.setCell(row, 3, '4');
    grid.setFilter('');
    grid.setSort(null);
    const out = parseDelimited(grid.serialize());
    expect(out.rows.map(r => r[0])).toEqual(['nama', 'Budi', 'Siti "Ana"', 'Ändrë', 'Wayan']);
    expect(out.rows[2][3]).toBe('4');
    expect(out.rows[1][3]).toBe('10');
  });

  test('undo/redo restores text exactly and tracks the saved point', () => {
    const grid = createGridModel(SAMPLE_CSV);
    grid.setCell(1, 0, 'Bambang');
    grid.addRow();
    grid.setCell(5, 0, 'Baru');
    grid.addColumn();
    expect(grid.history.isDirty()).toBe(true);
    grid.history.undo(); grid.history.undo(); grid.history.undo(); grid.history.undo();
    expect(grid.serialize()).toBe(SAMPLE_CSV);
    expect(grid.history.isDirty()).toBe(false);
    grid.history.redo();
    expect(grid.cell(1, 0)).toBe('Bambang');
    grid.history.markSaved();
    expect(grid.history.isDirty()).toBe(false);
    grid.history.undo();
    expect(grid.history.isDirty()).toBe(true);
  });

  test('ragged rows: editing past the end pads, undo trims back', () => {
    const grid = createGridModel('a,b,c\n1\n');
    grid.setCell(1, 2, 'z');
    expect(grid.serialize()).toBe('a,b,c\n1,,z\n');
    grid.history.undo();
    expect(grid.serialize()).toBe('a,b,c\n1\n');
  });

  test('literal TSV keeps stray quotes and rejects tabs/newlines inside cells', () => {
    const text = 'a\t"b\nc\td\n';
    const grid = createGridModel(text, { kind: 'tsv' });
    expect(grid.literal).toBe(true);
    expect(grid.serialize()).toBe(text);
    expect(() => grid.setCell(0, 0, 'x\ty')).toThrow(/tab/);
    grid.setCell(1, 1, 'e');
    expect(grid.serialize()).toBe('a\t"b\nc\te\n');
  });

  test('flags files whose quoting would be normalized on save', () => {
    expect(createGridModel(SAMPLE_CSV).exactRoundTrip).toBe(true);
    expect(createGridModel('a,b\r\nc,d\ne,f\n').exactRoundTrip).toBe(false);
  });
});
