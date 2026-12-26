import { describe, expect, test } from 'bun:test';
import * as XLSX from '../../../src/vendor/sheetjs/xlsx.mjs';
import { openXlsx } from '../../../src/core/documents/xlsx-model.js';
import { openXls, XLS_SAVE_BLOCKED } from '../../../src/core/documents/xls-model.js';
import { evaluateFormula, parseFormula, shiftFormula, FormulaUnsupported } from '../../../src/core/documents/formula.js';
import { formatCellValue } from '../../../src/core/documents/xlsx-styles.js';
import { must } from '../../platform/mock.js';
import { fixtureBytes, ooxmlLibs, zipText, JSZip } from './libs.js';

const evalWith = (src: string, cells: Record<string, string | number> = {}) =>
  evaluateFormula(src, { sheet: 'S', getValue: (sheet, ref) => cells[`${sheet}!${ref}`] ?? cells[ref] ?? null });

describe('formula engine', () => {
  test('arithmetic, precedence, comparison, text, and common functions', () => {
    const cells = { A1: 2, A2: 3, A3: 'x', B1: 10, 'Lain!C1': 5 };
    expect(evalWith('1+2*3^2', cells)).toBe(19);
    expect(evalWith('-2^2', cells)).toBe(4);
    expect(evalWith('SUM(A1:A3)+Lain!C1', cells)).toBe(10);
    expect(evalWith('AVERAGE(A1,A2)', cells)).toBe(2.5);
    expect(evalWith('IF(A1>1,"ya","tidak")&"!"', cells)).toBe('ya!');
    expect(evalWith('ROUND(10/3,2)', cells)).toBe(3.33);
    expect(evalWith('COUNT(A1:A3)', cells)).toBe(2);
    expect(evalWith('B1/0', cells)).toEqual({ error: '#DIV/0!' });
    expect(evalWith('IFERROR(B1/0,0)', cells)).toBe(0);
    expect(evalWith('50%*B1', cells)).toBe(5);
    expect(() => evalWith('VLOOKUP(1,A1:B2,2)', cells)).toThrow(FormulaUnsupported);
    expect(() => parseFormula('SUM(')).toThrow();
  });

  test('shared formulas shift relative refs only', () => {
    expect(shiftFormula('B2*2+$C$1+Lain!D2', 1, 2)).toBe('C4*2+$C$1+Lain!E4');
    expect(shiftFormula('SUM(B$2:B5)', 0, 3)).toBe('SUM(B$2:B8)');
  });

  test('number formats for display', () => {
    expect(formatCellValue(0.256, '0.0%')).toBe('25.6%');
    expect(formatCellValue(1234.5, '#,##0.00')).toBe('1,234.50');
    expect(formatCellValue(45292, 'yyyy-mm-dd')).toBe('2024-01-01');
    expect(formatCellValue(0.1 + 0.2, 'General')).toBe('0.3');
  });
});

describe('xlsx model', () => {
  test('second sheet, shared formulas, cross-sheet formulas, charts, and formatting are read', async () => {
    const model = await openXlsx(await fixtureBytes('sample.xlsx'), ooxmlLibs);
    expect(model.sheets.map(s => s.name)).toEqual(['Penjualan', 'Ringkasan']);
    expect(model.cell(0, 'C3')).toMatchObject({ text: '40', input: '=B3*2' });
    expect(model.cell(1, 'B1').text).toBe('120');
    expect(model.cell(0, 'A1').look.bold).toBe(true);
    const [chart] = model.charts(0);
    expect(chart).toMatchObject({ title: 'Penjualan per Bulan', type: 'column', anchor: 'E2' });
    expect(chart.series[0]).toEqual({ name: 'Jumlah', cats: ['Jan', 'Feb', 'Mar'], vals: [10, 20, 30] });
  });

  test('edit → undo → redo → save → reopen keeps results, formatting, chart data, and other parts', async () => {
    const original = await fixtureBytes('sample.xlsx');
    const model = await openXlsx(original, ooxmlLibs);
    model.setCellInput(0, 'B2', '15');
    model.setCellInput(0, 'C2', '=B2*3');
    model.applyFormat(0, ['A2', 'A3'], { italic: true, fill: '#FFF2CC' });
    expect(model.cell(0, 'B5').text).toBe('65');
    expect(model.cell(1, 'B1').text).toBe('130');
    expect(model.charts(0)[0].series[0].vals).toEqual([15, 20, 30]);
    model.history.undo();
    expect(model.cell(0, 'A2').look.italic).toBe(false);
    model.history.redo();
    expect(() => model.setCellInput(0, 'D1', '=SUM(')).toThrow(/Formula tidak valid/);

    const saved = await model.save();
    model.markSaved();
    expect(model.isDirty()).toBe(false);

    const reopened = await openXlsx(saved, ooxmlLibs);
    expect(reopened.cell(0, 'B2').text).toBe('15');
    expect(reopened.cell(0, 'C2').input).toBe('=B2*3');
    expect(reopened.cell(0, 'C3').input).toBe('=B3*2'); // dependent of the broken shared group
    expect(reopened.cell(0, 'B5').text).toBe('65');
    expect(reopened.cell(1, 'B1').text).toBe('130');
    expect(reopened.cell(0, 'A3').look).toMatchObject({ italic: true, fill: '#FFF2CC' });
    expect(reopened.charts(0)[0].series[0].vals).toEqual([15, 20, 30]);

    const chartXml = await zipText(saved, 'xl/charts/chart1.xml');
    expect(chartXml).toContain('<c:pt idx="0"><c:v>15</c:v></c:pt>');
    expect(await zipText(saved, 'xl/workbook.xml')).toContain('fullCalcOnLoad="1"');
    expect(await zipText(saved, 'xl/calcChain.xml')).toBeNull();
    expect(await zipText(saved, '[Content_Types].xml')).not.toContain('calcChain');
    // Untouched parts are carried over verbatim.
    for (const part of ['xl/sharedStrings.xml', 'xl/drawings/drawing1.xml']) {
      expect(await zipText(saved, part)).toBe(await zipText(original, part));
    }
    // The dependent sheet only gets a refreshed cached result.
    expect(await zipText(saved, 'xl/worksheets/sheet2.xml')).toBe(must(await zipText(original, 'xl/worksheets/sheet2.xml'), 'sheet2.xml').replace('<v>120</v>', '<v>130</v>'));
    // Style-only edits keep shared strings.
    expect(await zipText(saved, 'xl/worksheets/sheet1.xml')).toMatch(/<c r="A3" t="s" s="\d+"><v>3<\/v><\/c>/);
  });

  test('a save without edits leaves sheets untouched', async () => {
    const original = await fixtureBytes('sample.xlsx');
    const model = await openXlsx(original, ooxmlLibs);
    const saved = await model.save();
    for (const part of ['xl/worksheets/sheet1.xml', 'xl/workbook.xml', 'xl/styles.xml', 'xl/calcChain.xml']) {
      expect(await zipText(saved, part)).toBe(await zipText(original, part));
    }
  });

  test('new cells outside the used range are inserted in order', async () => {
    const model = await openXlsx(await fixtureBytes('sample.xlsx'), ooxmlLibs);
    model.setCellInput(1, 'A3', 'baru');
    model.setCellInput(1, 'D1', '=B1/2');
    const saved = await model.save();
    const xmlText = await zipText(saved, 'xl/worksheets/sheet2.xml');
    expect(xmlText).toMatch(/<c r="B1">.*<\/c><c r="D1"><f>B1\/2<\/f><v>60<\/v><\/c><\/row><row r="3"><c r="A3" t="inlineStr">/);
    expect(xmlText).toContain('<dimension ref="A1:D3"/>');
  });

  test('corrupt and strict-format workbooks raise readable errors', async () => {
    await expect(openXlsx(new TextEncoder().encode('x'), ooxmlLibs)).rejects.toThrow(/rusak/);
    const zip = await JSZip.loadAsync(await fixtureBytes('sample.xlsx'));
    zip.file('xl/workbook.xml', '<workbook xmlns="http://purl.oclc.org/ooxml/spreadsheetml/main"/>');
    await expect(openXlsx(await zip.generateAsync({ type: 'uint8array' }), ooxmlLibs)).rejects.toThrow(/Strict/);
  });
});

describe('xls model', () => {
  test('reads sheets, edits in memory, blocks Save, and converts explicitly to .xlsx', async () => {
    const model = openXls(await fixtureBytes('sample.xls'), { XLSX });
    expect(model.sheets.map(s => s.name)).toEqual(['Barang', 'Total']);
    expect(model.saveBlockedReason).toBe(XLS_SAVE_BLOCKED);
    expect(model.cell(0, 'A2').text).toBe('Pena');
    model.setCellInput(0, 'B2', '5');
    model.setCellInput(0, 'E2', '=B2*C2');
    expect(model.cell(0, 'E2').text).toBe('15000');
    model.history.undo();
    expect(model.cell(0, 'E2').text).toBe('');
    model.history.redo();
    await expect(model.save()).rejects.toThrow(/Simpan Sebagai/);
    const converted = model.saveAsXlsx();
    const wb = XLSX.read(converted, { type: 'array', cellFormula: true });
    expect(wb.SheetNames).toEqual(['Barang', 'Total']);
    expect(wb.Sheets.Barang.B2.v).toBe(5);
    expect(wb.Sheets.Barang.E2).toMatchObject({ f: 'B2*C2', v: 15000 });
    expect(wb.Sheets.Barang['!ref']).toBe('A1:E3');
  });

  test('rejects files that are not BIFF workbooks', () => {
    expect(() => openXls(new TextEncoder().encode('\u0000\u0001garbage'), { XLSX })).toThrow(/rusak/);
  });
});
