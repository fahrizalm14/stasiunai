// Shared context limit for long agent sessions, enforced by each CLI's own automatic compaction.

import { step } from './common.js';

/**
 * Every tool call resends the whole context, so a session is compacted well before the model limit.
 * Claude Code accepts 100,000 or more. Codex and Antigravity mostly pay for resent context, so they compact earlier.
 */
export const AUTO_COMPACT_TOKENS = { claude: 150_000, codex: 100_000, agy: 100_000 };

/**
 * One-shot tasks never grow, and a side chat is an unsaved fork that would pay for a summary it discards.
 * @param {{ minimal?: boolean, sideChat?: boolean }} opts
 */
export const limitsContext = opts => !opts.minimal && !opts.sideChat;

/**
 * Work Block row for a compaction made by the CLI.
 * @param {string} [key] @param {{ before?: number, after?: number, state?: 'running'|'done' }} [info]
 */
export function compactStep(key, { before, after, state = 'done' } = {}) {
  const format = count => count.toLocaleString('id-ID');
  const detail = !(before > 0) ? ''
    : after > 0 ? `${format(before)} menjadi ${format(after)} token` : `${format(before)} token sebelum dipadatkan`;
  const event = step('tool', 'Konteks dipadatkan', detail, state);
  return key ? { ...event, key } : event;
}
