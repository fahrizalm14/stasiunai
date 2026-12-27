// Console errors collected inside a page by src-tauri/src/browser_console.js. The page can forge them.
import { maskSecrets } from '../untrusted-text.js';
import { asList, field } from '../untrusted.js';

const KINDS = ['console', 'error', 'resource', 'rejection'];
const MAX_CHARS = 12_000;

/** One line block per error, newest last, or '' when there are none. `null` when the page has no usable list. */
export function consoleErrors(value: string, hidden: string, maxChars = MAX_CHARS): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  const kept: string[] = [];
  let length = 0;
  for (const entry of asList(field(parsed, 'entries')).slice(-60).reverse()) {
    const kind = field(entry, 'kind');
    const message = field(entry, 'message');
    const count = Number(field(entry, 'count'));
    if (typeof kind !== 'string' || !KINDS.includes(kind) || typeof message !== 'string') continue;
    const times = Number.isSafeInteger(count) && count > 1 ? ` (${count}x)` : '';
    const line = `[${kind}]${times} ${maskSecrets(message.slice(0, 2100), hidden)}`;
    if (length + line.length > maxChars) break;
    length += line.length;
    kept.unshift(line);
  }
  return kept.join('\n');
}
