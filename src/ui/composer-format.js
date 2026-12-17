// Pure Markdown editing helpers for the composer textarea: list continuation and inline marks.
// Each helper takes the text and selection and returns the next text and selection, or null when it does nothing.

/** @typedef {{ value: string, start: number, end: number }} TextEdit */

/** Visible bullet the composer shows instead of a Markdown dash. */
export const BULLET = '•';

const LIST_LINE = /^(\s*)([-*•]|\d+[.)])\s(.*)$/;

/** @param {string} value @param {number} index */
function lineStart(value, index) {
  return value.lastIndexOf('\n', index - 1) + 1;
}

/** @param {string} value @param {number} index */
function lineEnd(value, index) {
  const next = value.indexOf('\n', index);
  return next === -1 ? value.length : next;
}

/**
 * Space right after a `-` or `*` at the start of a line turns it into a visible bullet.
 * @param {string} value @param {number} start @param {number} end
 * @returns {TextEdit | null}
 */
export function autoBullet(value, start, end) {
  if (start !== end) return null;
  const from = lineStart(value, start);
  const typed = /^(\s*)[-*]$/.exec(value.slice(from, start));
  if (!typed) return null;
  const caret = start + 1;
  return { value: `${value.slice(0, start - 1)}${BULLET} ${value.slice(end)}`, start: caret, end: caret };
}

/**
 * Enter inside a list item: start the next item, or end the list when the item is empty.
 * @param {string} value @param {number} start @param {number} end
 * @returns {TextEdit | null}
 */
export function continueList(value, start, end) {
  if (start !== end) return null;
  const from = lineStart(value, start);
  const line = value.slice(from, lineEnd(value, start));
  const match = LIST_LINE.exec(line);
  if (!match || start - from < match[1].length + match[2].length + 1) return null;
  const [, indent, marker, content] = match;
  if (!content.trim()) {
    // An empty item ends the list: drop its marker and keep the cursor on the now-blank line.
    const next = value.slice(0, from) + indent + value.slice(from + line.length);
    return { value: next, start: from + indent.length, end: from + indent.length };
  }
  const numbered = /^\d+/.exec(marker);
  const nextMarker = numbered ? `${Number(numbered[0]) + 1}${marker.slice(numbered[0].length)}` : BULLET;
  const insert = `\n${indent}${nextMarker} `;
  const caret = start + insert.length;
  return { value: value.slice(0, start) + insert + value.slice(end), start: caret, end: caret };
}

/**
 * Wrap or unwrap the selection with an inline mark such as `**` or a backtick.
 * @param {string} value @param {number} start @param {number} end @param {string} mark
 * @returns {TextEdit}
 */
export function toggleWrap(value, start, end, mark) {
  const size = mark.length;
  const before = value.slice(start - size, start);
  const after = value.slice(end, end + size);
  if (before === mark && after === mark) {
    const next = value.slice(0, start - size) + value.slice(start, end) + value.slice(end + size);
    return { value: next, start: start - size, end: end - size };
  }
  const selected = value.slice(start, end);
  if (selected.length >= size * 2 && selected.startsWith(mark) && selected.endsWith(mark)) {
    const inner = selected.slice(size, selected.length - size);
    return { value: value.slice(0, start) + inner + value.slice(end), start, end: start + inner.length };
  }
  const next = value.slice(0, start) + mark + selected + mark + value.slice(end);
  return { value: next, start: start + size, end: end + size };
}
