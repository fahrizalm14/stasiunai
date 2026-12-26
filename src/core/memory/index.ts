// Deterministic memory index: the only part of memory that is sent with every agent request.
// Keep it small and byte-stable so provider prompt caches stay valid between sessions.

import { MEMORY_TYPES, type Memory } from './format.js';

export const INDEX_MAX_BYTES = 6000;
export const GLOBAL_HEADER = 'Memori (baca file di ~/.stasiunai/memory/<nama>.md bila relevan):';
const DESCRIPTION_STEPS = [140, 90, 60, 40];
const SHORTEST_DESCRIPTION = DESCRIPTION_STEPS[DESCRIPTION_STEPS.length - 1];

function bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function render(memories: Memory[], descriptionLimit: number, header: string, hidden = 0): string {
  const lines = memories.map(m => `- ${m.name}: ${m.description.slice(0, descriptionLimit)}`);
  if (hidden > 0) lines.push(`- (+${hidden} memori lain, lihat folder memori)`);
  return lines.length ? `${header}\n${lines.join('\n')}\n` : '';
}

/**
 * Stable sort by type order then name, then shrink descriptions (and finally drop the tail)
 * until the index fits INDEX_MAX_BYTES. Returns an empty string when there are no memories.
 */
export function buildIndex(memories: Memory[], maxBytes = INDEX_MAX_BYTES, header = GLOBAL_HEADER): string {
  const sorted = [...memories].sort((a, b) =>
    MEMORY_TYPES.indexOf(a.type) - MEMORY_TYPES.indexOf(b.type) || a.name.localeCompare(b.name));
  for (const limit of DESCRIPTION_STEPS) {
    const text = render(sorted, limit, header);
    if (bytes(text) <= maxBytes) return text;
  }
  let keep = sorted.length;
  while (keep > 0) {
    keep -= 1;
    const text = render(sorted.slice(0, keep), SHORTEST_DESCRIPTION, header, sorted.length - keep);
    if (bytes(text) <= maxBytes) return text;
  }
  return '';
}
