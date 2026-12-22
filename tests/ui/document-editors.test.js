import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNodePlatform } from '../../src/platform/node.js';
import { readDocumentDigest, digestBytes } from '../../src/core/documents/document-files.js';
import { createGridModel } from '../../src/core/documents/grid-model.js';
import { openXlsx } from '../../src/core/documents/xlsx-model.js';
import { evaluateFormula } from '../../src/core/documents/formula.js';
import { createSheetEditor } from '../../src/ui/documents/sheet-editor.js';
import { createGridEditor } from '../../src/ui/documents/grid-editor.js';
import { createDocxEditor } from '../../src/ui/documents/docx-editor.js';
import { createPptxEditor } from '../../src/ui/documents/pptx-editor.js';
import { createPdfEditor } from '../../src/ui/documents/pdf-editor.js';
import { createDocumentTabs } from '../../src/ui/documents/document-tabs.js';
import { createCodeEditorWindow } from '../../src/ui/code-editor-window.js';
import { createEditorSurface } from '../../src/ui/editor-surface.js';
import { createPromptModal } from '../../src/ui/prompt-modal.js';
import { createFilePicker } from '../../src/ui/file-picker.js';
import { fixtureBytes, ooxmlLibs, JSZip, PDFLib } from '../core/documents/libs.js';
import { makeFakeEditorPlatform } from './editor-platform-fixture.js';
import { waitFor, withDOM } from './dom-fixture.js';
import { inTemp } from '../temp.js';

function keyEvent(key, extra = {}) {
  return Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
    key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...extra,
  });
}

function mouseEvent(type, extra = {}) {
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), { button: 0, buttons: 1, clientX: 0, clientY: 0, ...extra });
}

// dom-fixture Element extends EventTarget without DOM bubbling; deliver delegated events directly.
function dispatchBubbled(container, target, event) {
  Object.defineProperty(event, 'target', { value: target, configurable: true });
  container.dispatchEvent(event);
}

describe('issue #160: bounded spreadsheet/CSV rendering and single-undo block delete', () => {
  test('sheet with cell at XFD1 renders bounded columns (<= 40) and deletes a 210-cell block in 1 undo', () => withDOM(async root => {
    const zip = await JSZip.loadAsync(await fixtureBytes('sample.xlsx'));
    let xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
    xml = xml.replace('</sheetData>', '<row r="25"><c r="XFD25" t="inlineStr"><is><t>far</t></is></c></row></sheetData>');
    zip.file('xl/worksheets/sheet1.xml', xml);
    const bytes = await zip.generateAsync({ type: 'uint8array' });

    let dirtyChanges = 0;
    const editor = await createSheetEditor({ bytes, kind: 'xlsx', libs: ooxmlLibs, onChange: () => { dirtyChanges += 1; } });
    root.append(editor.el);

    const headerCols = editor.el.querySelectorAll('.doc-grid-colhead');
    expect(headerCols.length).toBe(40);
    // Row 25 (index 24) => 26 rows rendered x 40 bounded columns (not 16,384 XFD columns).
    expect(editor.el.querySelectorAll('.doc-grid-cell').length).toBe(26 * 40);

    // Fill 210 cells (30 rows x 7 cols) and delete all in one block via Shift+click + Delete
    const pairs = [];
    for (let r = 0; r < 30; r += 1) {
      for (let c = 0; c < 7; c += 1) pairs.push([`${String.fromCharCode(65 + c)}${r + 1}`, `v${r}-${c}`]);
    }
    editor.model.setCells(0, pairs);
    editor.model.history.markSaved();

    const table = editor.el.querySelector('.doc-grid');
    const a1 = editor.el.querySelectorAll('.doc-grid-cell').find(td => td.dataset.row === '0' && td.dataset.col === '0');
    const g30 = editor.el.querySelectorAll('.doc-grid-cell').find(td => td.dataset.row === '29' && td.dataset.col === '6');
    dispatchBubbled(table, a1, mouseEvent('mousedown'));
    // Node survives mousedown without rebuild so dblclick works reliably.
    const a1After = editor.el.querySelectorAll('.doc-grid-cell').find(td => td.dataset.row === '0' && td.dataset.col === '0');
    expect(a1After).toBe(a1);

    dispatchBubbled(table, g30, mouseEvent('mousedown', { shiftKey: true }));
    table.dispatchEvent(keyEvent('Delete'));
    expect(editor.model.cell(0, 'A1').text).toBe('');
    expect(editor.model.cell(0, 'G30').text).toBe('');
    expect(editor.isDirty()).toBe(true);

    editor.undo();
    expect(editor.model.cell(0, 'A1').text).toBe('v0-0');
    expect(editor.model.cell(0, 'G30').text).toBe('v29-6');
    expect(editor.isDirty()).toBe(false);
    expect(dirtyChanges).toBeGreaterThan(0);
    editor.destroy();
  }));

  test('inline typing marks dirty before blur, clicking another cell commits cleanly, and formula bar commits on blur', () => withDOM(async root => {
    const bytes = await fixtureBytes('sample.xlsx');
    const editor = await createSheetEditor({ bytes, kind: 'xlsx', libs: ooxmlLibs, onChange: () => {} });
    root.append(editor.el);

    const table = editor.el.querySelector('.doc-grid');
    const a1 = editor.el.querySelectorAll('.doc-grid-cell').find(td => td.dataset.row === '0' && td.dataset.col === '0');
    const b1 = editor.el.querySelectorAll('.doc-grid-cell').find(td => td.dataset.row === '0' && td.dataset.col === '1');
    dispatchBubbled(table, a1, mouseEvent('mousedown'));
    dispatchBubbled(table, a1, mouseEvent('dblclick'));
    const input = editor.el.querySelector('.doc-cell-input');
    expect(input).not.toBeNull();
    input.value = 'Ubah';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.isDirty()).toBe(true);

    // Clicking another cell commits A1 without leaving editing stuck.
    dispatchBubbled(table, b1, mouseEvent('mousedown'));
    expect(editor.model.cell(0, 'A1').text).toBe('Ubah');
    expect(editor.el.querySelector('.doc-cell-input')).toBeNull();

    // Formula bar edit commits on blur.
    const fx = editor.el.querySelector('.doc-formula-input');
    fx.focus();
    fx.dispatchEvent(new Event('focus'));
    fx.value = 'Header B';
    fx.dispatchEvent(new Event('input', { bubbles: true }));
    fx.dispatchEvent(new Event('blur'));
    expect(editor.model.cell(0, 'B1').text).toBe('Header B');
    editor.destroy();
  }));

  test('wide CSV bounds rendered columns (<= 40), initializes active cell, and keeps filter/sort view-only', () => withDOM(async root => {
    const cols = Array.from({ length: 80 }, (_, i) => `C${i + 1}`);
    const row = Array.from({ length: 80 }, (_, i) => String(i + 1));
    const bytes = new TextEncoder().encode(`${cols.join(',')}\n${row.join(',')}\n`);
    let modelChanges = 0;
    const editor = createGridEditor({ bytes, kind: 'csv', onChange: () => { modelChanges += 1; } });
    root.append(editor.el);

    expect(editor.el.querySelectorAll('.doc-grid-colhead').length).toBe(40);
    expect(editor.statusText()).toBe('A1');

    // View-only filter must not emit document onChange.
    const filter = editor.el.querySelector('.doc-grid-filter');
    filter.value = '1';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
    expect(modelChanges).toBe(0);

    // Empty CSV addColumn creates a row/cell cleanly.
    const empty = createGridModel('');
    empty.addColumn();
    expect(empty.rowCount).toBe(1);
    expect(empty.columnCount()).toBe(1);
    empty.history.undo();
    expect(empty.rowCount).toBe(0);
    editor.destroy();
  }));

  test('formula whole-column and clamped huge ranges evaluate fast; missing cell refs & ISO date cells parse', async () => {
    const zip = await JSZip.loadAsync(await fixtureBytes('sample.xlsx'));
    zip.file('xl/worksheets/sheet2.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
      + '<row><c t="d"><v>2026-04-01</v></c><c><v>10</v></c></row>'
      + '<row><c/><c><v>20</v></c></row>'
      + '</sheetData></worksheet>');
    const model = await openXlsx(await zip.generateAsync({ type: 'uint8array' }), ooxmlLibs);
    expect(model.cell(1, 'A1').text).toBe('2026-04-01');
    expect(model.cell(1, 'B1').text).toBe('10');
    expect(model.cell(1, 'B2').text).toBe('20');

    model.setCellInput(1, 'C1', '=SUM(B:B)');
    model.setCellInput(1, 'C2', '=SUM(B1:B1048576)');
    expect(model.cell(1, 'C1').text).toBe('30');
    expect(model.cell(1, 'C2').text).toBe('30');

    // Multi-cell range passed where scalar is expected still yields #VALUE!.
    const scalarErr = evaluateFormula('A1:A1000+1', {
      sheet: 'S',
      getValue: () => 1,
      sheetBounds: () => ({ maxRow: 1, maxCol: 1 }),
    });
    expect(scalarErr).toEqual({ error: '#VALUE!' });
  });
});

describe('issue #161: preserve user focus when editing Word and PowerPoint', () => {
  test('Word commits paragraph text in place without rebuilding DOM or hijacking focus, and Escape keeps editing working', () => withDOM(async root => {
    const editor = await createDocxEditor({ bytes: await fixtureBytes('sample.docx'), libs: ooxmlLibs, onChange: () => {} });
    root.append(editor.el);

    const paras = editor.el.querySelectorAll('.doc-para');
    const p0 = paras[0];
    const p1 = paras[1];
    p0.focus();
    p0.textContent = 'Judul Diedit';
    p0.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.isDirty()).toBe(true);

    // Move focus to p1; p0 commits in place and focus stays on p1.
    p1.focus();
    expect(document.activeElement).toBe(p1);
    expect(editor.el.querySelectorAll('.doc-para')[0]).toBe(p0);
    expect(editor.el.querySelectorAll('.doc-para')[1]).toBe(p1);
    expect((await editor.model.blocks())[0].text).toBe('Judul Diedit');

    // Escape restores committed text without detaching blur listener for future edits.
    p1.blur = () => { if (document.activeElement === p1) { document.activeElement = null; p1.dispatchEvent(new Event('blur')); } };
    p1.textContent = 'Sementara';
    p1.dispatchEvent(keyEvent('Escape'));
    expect(document.activeElement).not.toBe(p1);
    expect(p1.textContent).toContain('Paragraf');

    p1.focus();
    p1.textContent = 'Berubah Lagi';
    p1.dispatchEvent(new Event('input', { bubbles: true }));
    p1.dispatchEvent(new Event('blur'));
    expect((await editor.model.blocks())[1].text).toBe('Berubah Lagi');
    editor.destroy();
  }));

  test('PowerPoint commits in place without losing focus, selects images on click, and jumps to undone slide', () => withDOM(async root => {
    const editor = await createPptxEditor({ bytes: await fixtureBytes('sample.pptx'), libs: ooxmlLibs, onChange: () => {} });
    root.append(editor.el);

    const p0 = editor.el.querySelector('.doc-slide-para');
    const imgBox = editor.el.querySelector('.is-image');
    p0.focus();
    p0.textContent = 'Slide 1 Baru';
    p0.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.isDirty()).toBe(true);

    // Clicking image commits text in place, selects the image, and keeps focus on the image.
    imgBox.focus();
    imgBox.dispatchEvent(new Event('click'));
    expect(document.activeElement).toBe(imgBox);
    expect(imgBox.className).toContain('is-selected');
    expect(editor.el.querySelector('.doc-slide-para')).toBe(p0);
    expect((await editor.model.slide(0)).shapes[0].paragraphs[0].text).toBe('Slide 1 Baru');

    // Switch to slide 2, then undo slide 1 edit -> switches back to slide 1.
    const nextBtn = editor.el.querySelectorAll('.doc-tool-btn').find(b => b.getAttribute('aria-label') === 'Slide berikutnya');
    nextBtn.dispatchEvent(new Event('click'));
    await waitFor(() => editor.el.querySelector('.doc-slide-para')?.textContent, 'Poin satu');
    expect(editor.statusText()).toBe('Slide 2 / 2');
    editor.undo();
    await waitFor(() => editor.el.querySelector('.doc-slide-para')?.textContent, 'Judul Presentasi');
    expect(editor.statusText()).toBe('Slide 1 / 2');
    editor.destroy();
  }));
});

describe('issue #162: code editor tab state persistence and duplicate tab prevention', () => {
  test('editor-surface preserves per-tab Doc, cursor, and scroll across tab switches and refreshes', async () => withDOM(async root => {
    const docs = new Map();
    let activeDoc = null;
    const scroll = { left: 0, top: 0 };
    const options = {};
    const makeDoc = text => {
      let val = text;
      const docObj = {
        getValue: () => val,
        setValue: next => { val = next; },
        marker: Symbol('doc'),
      };
      return docObj;
    };
    const mockCM = Object.assign((_host, cfg) => {
      activeDoc = makeDoc(cfg.value || '');
      let cursor = { line: 0, ch: 0 };
      return {
        on() {},
        getDoc: () => activeDoc,
        swapDoc: next => { const prev = activeDoc; activeDoc = next; return prev; },
        getValue: () => activeDoc.getValue(),
        setValue: next => activeDoc.setValue(next),
        setOption: (k, v) => { options[k] = v; },
        setCursor: pos => { cursor = { ...pos }; },
        getCursor: () => ({ ...cursor }),
        getScrollInfo: () => ({ ...scroll }),
        scrollTo: (l, t) => { scroll.left = l; scroll.top = t; },
        clearHistory() {},
        focus() {},
        refresh() {},
      };
    }, { Doc: (text) => makeDoc(text) });

    const surface = createEditorSurface(root, { loadCoreImpl: async () => mockCM, loadModeImpl: async () => {} });
    await surface.setDocument({ content: 'line1\nline2\nline3\nline4', path: 'a.js' });
    docs.set('a.js', activeDoc);
    // Simulate user scrolling and moving cursor in a.js
    await surface.ensureEngine();
    const cmDocA = activeDoc;
    surface.setDocument({ content: 'other1\nother2', path: 'b.js' });
    expect(activeDoc).not.toBe(cmDocA);

    // Switch back to a.js -> reuses exact same Doc instance (undo history preserved!)
    await surface.setDocument({ content: 'line1\nline2\nline3\nline4', path: 'a.js' });
    expect(activeDoc).toBe(cmDocA);

    // Refresh same tab keeps scroll position instead of jumping to top.
    scroll.top = 120;
    scroll.left = 15;
    await surface.setDocument({ content: 'line1\nline2\nline3\nline4\nline5', path: 'a.js' });
    expect(scroll).toEqual({ left: 15, top: 120 });
    surface.destroy();
  }));

  test('concurrent openFile calls for JS, image, and document never create duplicate tabs', () => withDOM(async root => {
    const shell = document.createElement('div');
    root.append(shell);
    const { platform } = makeFakeEditorPlatform({
      '/proj/a.js': 'export const a = 1;\n',
      '/proj/img.gif': 'GIF89a123456',
      '/proj/data.csv': 'a,b\n1,2\n',
    });
    const origReadText = platform.fs.readText.bind(platform.fs);
    platform.fs.readText = async p => { await Bun.sleep(20); return origReadText(p); };

    const editor = createCodeEditorWindow({ shell, cwd: '/proj', getPlatform: () => platform, loadCoreImpl: () => Promise.reject(new Error('offline')) });
    editor.setOpen(true);
    await Promise.all([
      editor.openFile('a.js'), editor.openFile('a.js'),
      editor.openFile('img.gif'), editor.openFile('img.gif'),
      editor.openFile('data.csv'), editor.openFile('data.csv'),
    ]);
    expect(editor.tabCount()).toBe(3);
    editor.destroy();
  }));
});

describe('PDF, dialogs, and fast disk digest', () => {
  test('PDF cancels concurrent renders cleanly, handles cancelled Note prompt, clears search, and aborts indexing on destroy', () => withDOM(async root => {
    const toasts = [];
    let cancelledCount = 0;
    let getTextCalls = 0;
    const makeTask = () => {
      let rejectFn;
      const promise = new Promise((_resolve, reject) => { rejectFn = reject; });
      return {
        promise,
        cancel() {
          cancelledCount += 1;
          rejectFn(Object.assign(new Error('cancelled'), { name: 'RenderingCancelledException' }));
        },
      };
    };
    let taskCount = 0;
    const fakePdf = {
      numPages: 3,
      async getPage() {
        return {
          getViewport: ({ scale }) => ({ width: 400 * scale, height: 300 * scale, scale, transform: [scale, 0, 0, scale, 0, 0], convertToViewportRectangle: r => r, convertToPdfPoint: (x, y) => [x, y] }),
          render() {
            taskCount += 1;
            // Initial render resolves immediately; page 2 render stays pending so zoom cancels it.
            if (taskCount === 2) return makeTask();
            return { promise: Promise.resolve(), cancel() {} };
          },
          async getTextContent() {
            getTextCalls += 1;
            await Bun.sleep(15);
            return { items: [{ str: 'halo', transform: [1, 0, 0, 1, 10, 10], width: 30 }] };
          },
        };
      },
      async destroy() {},
    };
    const fakePdfjs = {
      Util: { transform: (_a, b) => b },
      getDocument: () => ({ promise: Promise.resolve(fakePdf), destroy() {} }),
    };
    const bytes = await fixtureBytes('sample.pdf');
    const editor = await createPdfEditor({
      bytes,
      libs: { pdfjs: fakePdfjs, PDFLib },
      onChange: () => {},
      toast: msg => toasts.push(msg),
      promptText: async () => null,
    });
    root.append(editor.el);

    const nextBtn = editor.el.querySelectorAll('.doc-tool-btn').find(b => b.getAttribute('aria-label') === 'Halaman berikutnya');
    const zoomInBtn = editor.el.querySelectorAll('.doc-tool-btn').find(b => b.getAttribute('aria-label') === 'Perbesar');
    nextBtn.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    zoomInBtn.dispatchEvent(new Event('click'));
    await Bun.sleep(5);
    expect(cancelledCount).toBeGreaterThan(0);
    expect(toasts).toEqual([]);

    // Cancelled note prompt must not add an annotation or hang.
    const noteBtn = editor.el.querySelectorAll('.doc-tool-btn').find(b => b.getAttribute('aria-label') === 'Anotasi Catatan');
    noteBtn.dispatchEvent(new Event('click'));
    const overlay = editor.el.querySelector('.doc-pdf-overlay');
    overlay.dispatchEvent(keyEvent('Enter'));
    await Bun.sleep(10);
    expect(editor.isDirty()).toBe(false);

    // Search clearing resets info immediately.
    const searchInput = editor.el.querySelector('.doc-pdf-search');
    searchInput.value = 'halo';
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(editor.el.querySelector('.doc-pdf-match')).toBeNull();

    // Pointercancel cleans up ghost rectangle.
    const boxBtn = editor.el.querySelectorAll('.doc-tool-btn').find(b => b.getAttribute('aria-label') === 'Anotasi Kotak');
    boxBtn.dispatchEvent(new Event('click'));
    overlay.dispatchEvent(Object.assign(new Event('pointerdown', { cancelable: true }), { button: 0, pointerId: 1, clientX: 80, clientY: 30 }));
    expect(editor.el.querySelector('.is-ghost')).not.toBeNull();
    overlay.dispatchEvent(new Event('pointercancel'));
    expect(editor.el.querySelector('.is-ghost')).toBeNull();

    editor.destroy();
    const callsAfterDestroy = getTextCalls;
    await Bun.sleep(40);
    expect(getTextCalls).toBe(callsAfterDestroy);
  }));

  test('promptModal and filePicker invoke onClose when cancelled', () => withDOM(async root => {
    let promptClosed = false;
    const prompt = createPromptModal(root, 'test-prompt');
    prompt({ title: 'Note', label: 'Text', confirmLabel: 'OK', onSubmit: async () => {}, onClose: () => { promptClosed = true; } });
    const promptDlg = root.querySelector('dialog');
    promptDlg.close();
    expect(promptClosed).toBe(true);
    prompt.destroy();

    const { platform } = makeFakeEditorPlatform({ '/home/u/pic.png': 'x' });
    let pickerClosed = false;
    const picker = createFilePicker(root, { getPlatform: () => platform });
    await picker.open({ initialPath: '/home/u', onPick: () => {}, onClose: () => { pickerClosed = true; } });
    picker.close();
    expect(pickerClosed).toBe(true);
  }));

  test('readDocumentDigest matches digestBytes and checkExternal skips full read when unchanged', () => withDOM(() => inTemp(async root => {
    const bytes = await fixtureBytes('sample.xlsx');
    await writeFile(join(root, 'book.xlsx'), bytes);
    const base = createNodePlatform();
    const info = await readDocumentDigest(base, root, 'book.xlsx');
    expect(info.tooLarge).toBe(false);
    expect(info.digest).toBe(await digestBytes(bytes));

    let fullReadCalls = 0;
    const spy = {
      ...base,
      proc: {
        ...base.proc,
        run(cmd, args, opts) {
          if (args.some(a => a.includes('encode_base64'))) fullReadCalls += 1;
          return base.proc.run(cmd, args, opts);
        },
      },
    };
    const tabs = createDocumentTabs({ getPlatform: () => spy, getCwd: () => root, onChange: () => {} });
    const tab = await tabs.open('book.xlsx');
    expect(fullReadCalls).toBe(1);
    expect(await tabs.checkExternal(tab)).toBe('unchanged');
    expect(fullReadCalls).toBe(1); // Skipped full base64 read!
  })));
});
