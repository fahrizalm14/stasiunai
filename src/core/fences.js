// Fence tracking so that `stasiunai-*` blocks quoted inside another code block stay inert.

// Plan and question openings may be glued to preceding text, so match them anywhere at line end.
const CONTROL_OPENING = /(?:`{3,}|~{3,})[ \t]*stasiunai-(?:plan|question)[ \t]*$/i;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const LANGUAGE_TAG = /^[a-z0-9+#-]+$/;

/**
 * Ranges holding the content of ordinary (non plan/question) fences, closed or still open.
 * @param {string} text
 * @returns {Array<[number, number]>}
 */
export function quotedRanges(text) {
  /** @type {Array<[number, number]>} */
  const ranges = [];
  let offset = 0;
  let outer = null;
  let control = false;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const fence = FENCE_LINE.exec(line);
    if (outer) {
      if (fence && fence[1].startsWith(outer.marker) && !fence[2].trim()) {
        ranges.push([outer.body, offset]);
        outer = null;
      }
    } else if (CONTROL_OPENING.test(line)) {
      control = true;
    } else if (fence && (fence[1][0] === '~' || !fence[2].includes('`'))) {
      // A control block may close with prose glued on; a language tag means a new code block.
      if (!control || LANGUAGE_TAG.test(fence[2].trim())) {
        outer = { marker: fence[1], body: offset + raw.length + 1 };
      }
      control = false;
    }
    offset += raw.length + 1;
  }
  if (outer) ranges.push([outer.body, text.length]);
  return ranges;
}

/** @param {Array<[number, number]>} ranges @param {number} index */
export function isQuoted(ranges, index) {
  return ranges.some(([start, end]) => index >= start && index < end);
}
