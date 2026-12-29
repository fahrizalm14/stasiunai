// Console errors collected inside a page by src-tauri/src/browser_console.js. The page can forge them.
import { maskSecrets } from '../untrusted-text.js';
import { asList, field } from '../untrusted.js';

const KINDS = ['console', 'error', 'resource', 'rejection'];
const MAX_CHARS = 4_000;
const MAX_ENTRY_CHARS = 500;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** One line block per unique error (aggregated with counts), newest last, or '' when there are none. `null` when the page has no usable list. */
export function consoleErrors(value: string, hidden: string, maxChars = MAX_CHARS, maxEntryChars = MAX_ENTRY_CHARS): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  const aggregated = new Map<string, { kind: string; text: string; count: number }>();
  for (const entry of asList(field(parsed, 'entries')).slice(-60)) {
    const kind = field(entry, 'kind');
    const message = field(entry, 'message');
    const rawCount = Number(field(entry, 'count'));
    if (typeof kind !== 'string' || !KINDS.includes(kind) || typeof message !== 'string') continue;
    const count = Number.isSafeInteger(rawCount) && rawCount > 1 ? rawCount : 1;
    const text = clip(maskSecrets(message, hidden), maxEntryChars);
    const key = `${kind}\0${text}`;
    const existing = aggregated.get(key);
    if (existing) {
      // Refresh recency order while summing repeated occurrences across non-consecutive entries.
      aggregated.delete(key);
      aggregated.set(key, { kind, text, count: existing.count + count });
    } else {
      aggregated.set(key, { kind, text, count });
    }
  }
  const kept: string[] = [];
  let length = 0;
  for (const item of [...aggregated.values()].reverse()) {
    const times = item.count > 1 ? ` (${item.count}x)` : '';
    const line = `[${item.kind}]${times} ${item.text}`;
    if (length + line.length > maxChars) break;
    length += line.length;
    kept.unshift(line);
  }
  return kept.join('\n');
}
