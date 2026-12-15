// Deterministic memory index: the only part of memory that is sent with every agent request.
// Keep it small and byte-stable so provider prompt caches stay valid between sessions.

import { MEMORY_TYPES } from './format.js';

export const INDEX_MAX_BYTES = 6000;
export const GLOBAL_HEADER = 'Memori (baca file di ~/.stasiunai/memory/<nama>.md bila relevan):';
const DESCRIPTION_STEPS = [140, 90, 60, 40];

/** @param {string} text */
function bytes(text) {
  return new TextEncoder().encode(text).length;
}

/**
 * @param {import('./format.js').Memory[]} memories
 * @param {number} descriptionLimit
 */
function render(memories, descriptionLimit, header, hidden = 0) {
  const lines = memories.map(m => `- ${m.name}: ${m.description.slice(0, descriptionLimit)}`);
  if (hidden > 0) lines.push(`- (+${hidden} memori lain, lihat folder memori)`);
  return lines.length ? `${header}\n${lines.join('\n')}\n` : '';
}

/**
 * Stable sort by type order then name, then shrink descriptions (and finally drop the tail)
 * until the index fits INDEX_MAX_BYTES.
 * @param {import('./format.js').Memory[]} memories
 * @returns {string} Empty string when there are no memories.
 */
export function buildIndex(memories, maxBytes = INDEX_MAX_BYTES, header = GLOBAL_HEADER) {
  const sorted = [...memories].sort((a, b) =>
    MEMORY_TYPES.indexOf(a.type) - MEMORY_TYPES.indexOf(b.type) || a.name.localeCompare(b.name));
  for (const limit of DESCRIPTION_STEPS) {
    const text = render(sorted, limit, header);
    if (bytes(text) <= maxBytes) return text;
  }
  let keep = sorted.length;
  while (keep > 0) {
    keep -= 1;
    const text = render(sorted.slice(0, keep), DESCRIPTION_STEPS.at(-1), header, sorted.length - keep);
    if (bytes(text) <= maxBytes) return text;
  }
  return '';
}
