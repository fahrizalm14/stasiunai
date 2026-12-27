import { describe, expect, test } from 'bun:test';
import type { CodeMirrorEditor, CodeMirrorLineToken } from '../../src/ui/editor-assets.js';
import type { DecorationReader } from '../../src/ui/editor-decorations.js';
import { bracketDepthSpans, createEditorDecorations, indentGuideSpans } from '../../src/ui/editor-decorations.js';

function readerFrom(lines: string[], tokens: Record<number, CodeMirrorLineToken[]> = {}): DecorationReader {
  return {
    lineCount: () => lines.length,
    getLine: line => lines[line] ?? '',
    getLineTokens: line => tokens[line] ?? [],
  };
}

function token(start: number, string: string, type: string | null = null): CodeMirrorLineToken {
  return { start, end: start + string.length, string, type };
}

describe('indentGuideSpans', () => {
  test('one guide per two-space indent unit and none for blank lines', () => {
    const lines = ['a', '  b', '    c', '', '      d'];
    const spans = indentGuideSpans(readerFrom(lines), 2, { from: 0, to: lines.length - 1 });

    expect(spans.filter(span => span.line === 0)).toEqual([]);
    expect(spans.filter(span => span.line === 1)).toEqual([
      { line: 1, from: 0, to: 2, className: 'code-indent-guide' },
    ]);
    expect(spans.filter(span => span.line === 2).map(span => [span.from, span.to])).toEqual([[0, 2], [2, 4]]);
    expect(spans.filter(span => span.line === 3)).toEqual([]);
    expect(spans.filter(span => span.line === 4)).toHaveLength(3);
  });

  test('only lines inside the visible range are decorated', () => {
    const lines = ['  a', '    b', '      c'];
    const spans = indentGuideSpans(readerFrom(lines), 2, { from: 2, to: 2 });

    expect(new Set(spans.map(span => span.line))).toEqual(new Set([2]));
    expect(spans).toHaveLength(3);
  });
});

describe('bracketDepthSpans', () => {
  test('nested brackets get depth classes and a closing bracket shares its opener class', () => {
    const lines = ['f((x)'];
    const tokens = { 0: [token(0, 'f', 'variable'), token(1, '((', 'bracket'), token(3, 'x', 'variable'), token(4, ')', 'bracket')] };
    const spans = bracketDepthSpans(readerFrom(lines, tokens), { from: 0, to: 0 });

    expect(spans.map(span => [span.from, span.className])).toEqual([
      [1, 'code-bracket-depth-1'],
      [2, 'code-bracket-depth-2'],
      [4, 'code-bracket-depth-2'],
    ]);
  });

  test('brackets inside strings, comments, and regular expressions are ignored', () => {
    const lines = ['"("  // )', '/[(]/'];
    const tokens = {
      0: [token(0, '"("', 'string'), token(3, '  '), token(5, '// )', 'comment')],
      1: [token(0, '/[(]/', 'string-2 regexp')],
    };
    expect(bracketDepthSpans(readerFrom(lines, tokens), { from: 0, to: 1 })).toEqual([]);
  });

  test('depth carries across lines outside the visible range', () => {
    const lines = ['(', '(x)'];
    const tokens = {
      0: [token(0, '(', 'bracket')],
      1: [token(0, '(', 'bracket'), token(2, ')', 'bracket')],
    };
    const spans = bracketDepthSpans(readerFrom(lines, tokens), { from: 1, to: 1 });

    // Line 0 is not visible, but its open bracket still makes line 1 depth 2.
    expect(spans.map(span => [span.line, span.from, span.className])).toEqual([
      [1, 0, 'code-bracket-depth-2'],
      [1, 2, 'code-bracket-depth-2'],
    ]);
  });
});

describe('createEditorDecorations', () => {
  function fakeEditor(lines: string[]) {
    const listeners: Record<string, Array<() => void>> = {};
    const marks: Array<{ from: unknown, to: unknown, className: string, cleared: boolean }> = [];
    const textWrites: string[] = [];
    const cm: CodeMirrorEditor = {
      getValue: () => lines.join('\n'),
      setValue: text => { textWrites.push(text); },
      on: (event, listener) => { (listeners[event] ??= []).push(listener); },
      lineCount: () => lines.length,
      getLine: line => lines[line] ?? '',
      getLineTokens: () => [],
      getScrollInfo: () => ({ left: 0, top: 0, clientHeight: 1000 }),
      lineAtHeight: () => lines.length - 1,
      markText: (from, to, options) => {
        const mark = { from, to, className: options.className, cleared: false };
        marks.push(mark);
        return { clear() { mark.cleared = true; } };
      },
    };
    return { cm, marks, textWrites, fire: (event: string) => listeners[event]?.forEach(listener => listener()) };
  }

  test('scrolling reuses bracket depth and batches marker writes per viewport', async () => {
    const editor = fakeEditor(Array(12000).fill('  code'));
    let top = 10000;
    let reads = 0;
    let paints = 0;
    editor.cm.getScrollInfo = () => ({ top, left: 0, clientHeight: 10 });
    editor.cm.lineAtHeight = height => height;
    editor.cm.getLineTokens = line => {
      reads += 1;
      return [token(0, line === 0 ? '{' : '()')];
    };
    editor.cm.operation = run => { paints += 1; run(); };
    const decorations = createEditorDecorations(editor.cm);
    try {
      const deadline = Date.now() + 2000;
      while (!paints && Date.now() < deadline) await Bun.sleep(10);
      expect(paints).toBe(1);
      expect(reads).toBe(10031);
      reads = 0;
      top += 5;
      editor.fire('scroll');
      await Bun.sleep(120);
      expect(paints).toBe(2);
      expect(reads).toBe(51);
      expect(editor.marks.some(mark => !mark.cleared && mark.className === 'code-bracket-depth-2')).toBe(true);
      editor.fire('scroll');
      await Bun.sleep(120);
      expect(paints).toBe(2);
    } finally {
      decorations.destroy();
    }
  });

  test('marks indent guides after the debounce and never writes document text', async () => {
    const lines = ['if (a) {', '  b()', '}'];
    const editor = fakeEditor(lines);
    const decorations = createEditorDecorations(editor.cm);

    await new Promise(resolve => setTimeout(resolve, 120));

    expect(editor.marks.map(mark => mark.className)).toEqual(['code-indent-guide']);
    expect(editor.textWrites).toEqual([]);
    expect(editor.cm.getValue()).toBe(lines.join('\n'));
    decorations.destroy();
  });

  test('a change event rebuilds marks and destroy clears them', async () => {
    const editor = fakeEditor(['  a']);
    const decorations = createEditorDecorations(editor.cm);
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(editor.marks.filter(mark => !mark.cleared)).toHaveLength(1);

    editor.fire('change');
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(editor.marks.filter(mark => mark.cleared)).toHaveLength(1);
    expect(editor.marks.filter(mark => !mark.cleared)).toHaveLength(1);

    decorations.destroy();
    expect(editor.marks.every(mark => mark.cleared)).toBe(true);
  });

  test('a scheduled rebuild does not run after destroy', async () => {
    const editor = fakeEditor(['  a']);
    const decorations = createEditorDecorations(editor.cm);
    decorations.destroy();
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(editor.marks).toEqual([]);
  });
});
