// Visual-only CodeMirror decorations: indent guides and bracket depth colors.
// Marks never change document text. They are cleared and rebuilt for the visible
// lines after edits, scrolling, and document swaps.

import type { CodeMirrorEditor, CodeMirrorLineToken } from './editor-assets.js';

/** Indent width in spaces; must match indentUnit and tabSize in editor-surface.ts. */
export const EDITOR_INDENT_UNIT = 2;

const BRACKET_DEPTH_CLASS_COUNT = 4;
const OPEN_BRACKETS = '([{';
const CLOSE_BRACKETS = ')]}';
// Brackets inside strings, comments, and regular expressions are not structural.
const IGNORED_TOKEN_TYPE = /string|comment|regexp/;
const OVERSCAN_LINES = 20;
const REFRESH_DELAY_MS = 60;

export interface DecorationSpan { line: number, from: number, to: number, className: string }
export interface LineRange { from: number, to: number }

/** Read-only view of the document needed to compute decorations. */
export interface DecorationReader {
  lineCount(): number;
  getLine(line: number): string;
  getLineTokens(line: number): CodeMirrorLineToken[];
}

function clampRange(range: LineRange, lineCount: number): LineRange {
  return {
    from: Math.max(0, Math.min(range.from, lineCount - 1)),
    to: Math.max(0, Math.min(range.to, lineCount - 1)),
  };
}

/** One indent guide span per indent unit of leading spaces, for non-blank lines in range. */
export function indentGuideSpans(reader: DecorationReader, unit: number, range: LineRange): DecorationSpan[] {
  const spans: DecorationSpan[] = [];
  if (unit <= 0) return spans;
  const lineCount = reader.lineCount();
  if (lineCount <= 0) return spans;
  const visible = clampRange(range, lineCount);
  for (let line = visible.from; line <= visible.to; line += 1) {
    const text = reader.getLine(line);
    let lead = 0;
    while (lead < text.length && text[lead] === ' ') lead += 1;
    // Blank or whitespace-only lines get no guides.
    if (lead === text.length) continue;
    const levels = Math.floor(lead / unit);
    for (let level = 0; level < levels; level += 1) {
      spans.push({ line, from: level * unit, to: (level + 1) * unit, className: 'code-indent-guide' });
    }
  }
  return spans;
}

/**
 * Bracket depth spans. The scan resumes from the last cached line before
 * the visible range, but spans are only emitted for lines in range.
 * Brackets in string, comment, or regexp tokens are skipped. A matching
 * open/close pair shares a color class.
 */
export function bracketDepthSpans(reader: DecorationReader, range: LineRange, depths: number[] = [0]): DecorationSpan[] {
  const spans: DecorationSpan[] = [];
  const lineCount = reader.lineCount();
  if (lineCount <= 0) return spans;
  const visible = clampRange(range, lineCount);
  // Only the nesting depth determines the next color. Cache it at each line start.
  const start = Math.min(visible.from, depths.length - 1);
  let depth = depths[start];
  for (let line = start; line <= visible.to; line += 1) {
    const inRange = line >= visible.from;
    for (const token of reader.getLineTokens(line)) {
      if (IGNORED_TOKEN_TYPE.test(token.type ?? '')) continue;
      for (let i = 0; i < token.string.length; i += 1) {
        const char = token.string[i] ?? '';
        let depthClass: number | undefined;
        if (OPEN_BRACKETS.includes(char)) {
          depthClass = (depth % BRACKET_DEPTH_CLASS_COUNT) + 1;
          depth += 1;
        } else if (depth && CLOSE_BRACKETS.includes(char)) {
          depth -= 1;
          depthClass = (depth % BRACKET_DEPTH_CLASS_COUNT) + 1;
        }
        if (depthClass === undefined || !inRange) continue;
        const col = token.start + i;
        spans.push({ line, from: col, to: col + 1, className: `code-bracket-depth-${depthClass}` });
      }
    }
    depths[line + 1] = depth;
  }
  return spans;
}

/** Lines to decorate: the visible area plus a small overscan so fast scrolling has marks ready. */
function visibleRange(cm: CodeMirrorEditor): LineRange {
  const lineCount = cm.lineCount?.() ?? 0;
  const info = cm.getScrollInfo?.();
  if (!info || typeof cm.lineAtHeight !== 'function' || info.clientHeight === undefined) {
    return { from: 0, to: Math.min(lineCount, 200) - 1 };
  }
  const from = cm.lineAtHeight(info.top, 'local');
  const to = cm.lineAtHeight(info.top + info.clientHeight, 'local');
  return clampRange({ from: from - OVERSCAN_LINES, to: to + OVERSCAN_LINES }, lineCount);
}

/** Adapter from the optional CodeMirror surface to the reader used by the span functions. */
function readerFor(cm: CodeMirrorEditor): DecorationReader | null {
  if (!cm.lineCount || !cm.getLine || !cm.getLineTokens) return null;
  return {
    lineCount: () => cm.lineCount?.() ?? 0,
    getLine: line => cm.getLine?.(line) ?? '',
    getLineTokens: line => cm.getLineTokens?.(line) ?? [],
  };
}

export interface EditorDecorations {
  /** Invalidate all cached depths after a document or syntax mode change. */
  schedule(): void;
  refresh(): void;
  destroy(): void;
}

/**
 * Keep indent guides and bracket depth marks in sync with the editor.
 * Rebuilds run on a short timer, so typing and scrolling do not rebuild per event.
 */
export function createEditorDecorations(cm: CodeMirrorEditor): EditorDecorations {
  const reader = readerFor(cm);
  let markers: { clear(): void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;
  const depths = [0];
  let drawn: LineRange | null = null;

  function clearMarkers() {
    for (const marker of markers) marker.clear();
    markers = [];
  }

  function rebuild() {
    timer = null;
    if (destroyed || !reader || !cm.markText) return;
    const range = visibleRange(cm);
    if (drawn?.from === range.from && drawn.to === range.to) return;
    // Yield between batches on a large jump into an uncached document.
    const next = depths.length - 1;
    if (range.from - next > 250) {
      const end = next + 249;
      bracketDepthSpans(reader, { from: end, to: end }, depths);
      timer = setTimeout(rebuild, 0);
      return;
    }
    const spans = [
      ...indentGuideSpans(reader, EDITOR_INDENT_UNIT, range),
      ...bracketDepthSpans(reader, range, depths),
    ];
    drawn = range;
    const paint = () => {
      clearMarkers();
      for (const span of spans) {
        const marker = cm.markText?.({ line: span.line, ch: span.from }, { line: span.line, ch: span.to }, { className: span.className });
        if (marker) markers.push(marker);
      }
    };
    if (cm.operation) cm.operation(paint);
    else paint();
  }

  function invalidate(from = 0) {
    depths.length = Math.min(depths.length, from + 1);
    drawn = null;
    schedule();
  }

  function schedule() {
    if (destroyed || !reader) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(rebuild, REFRESH_DELAY_MS);
  }

  cm.on?.('change', (_, change) => invalidate(change?.from.line));
  cm.on?.('scroll', schedule);
  schedule();

  return {
    schedule: invalidate,
    refresh: schedule,
    destroy() {
      destroyed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      clearMarkers();
    },
  };
}
