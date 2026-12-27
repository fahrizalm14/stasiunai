// Server output as plain lines, and the local address it announces.

import { resolveBrowserUrl } from '../browser-url.js';

const MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
// CSI, OSC (including hyperlinks) and single-character escape sequences.
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

const ADDRESS = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|(?:[a-z\d-]+\.)+localhost)(?::\d{1,5})?(?:\/[^\s"'<>)\]},]*)?/i;
const LISTENING = /\b(?:listen(?:ing)?|running|started|ready|serving|available)\b/i;
const HOST_PORT = /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b/i;
const PORT = /\bport\b\D{0,12}(\d{2,5})\b/i;
// Other services, or an occupied port, that a server mentions while starting.
const OTHER_SERVICE = /\b(?:proxy(?:ing)?|cors|origins?|database|postgres(?:ql)?|mysql|mongo(?:db)?|redis|debugger|inspect(?:or)?|websocket|smtp|in use|EADDRINUSE)\b/i;

/** Local address in one line of output, or '' when there is none. */
export function findServerUrl(line: string): string {
  if (OTHER_SERVICE.test(line)) return '';
  let address = ADDRESS.exec(line)?.[0].replace('[::]', '[::1]').replace(/[.,;:]+$/, '');
  if (!address && LISTENING.test(line)) {
    const port = (HOST_PORT.exec(line) ?? PORT.exec(line))?.[1];
    if (port) address = `http://localhost:${port}`;
  }
  if (!address) return '';
  const result = resolveBrowserUrl(address);
  return 'url' in result && result.local ? result.url : '';
}

/** Bounded log of one server. Each stream keeps its own unfinished line. */
export function createServerLog(onLine: (line: string) => void) {
  const lines: string[] = [];
  const partial = new Map<string, string>();

  function push(raw: string) {
    const line = raw.replace(ESCAPES, '').replace(CONTROL, '');
    lines.push(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    onLine(line.slice(0, MAX_LINE_CHARS));
  }

  return {
    write(stream: string, chunk: string) {
      const text = (partial.get(stream) ?? '') + chunk;
      // A trailing \r may be the first half of \r\n.
      const parts = text.split(/\r\n|\n|\r(?!$)/);
      const rest = parts.pop() ?? '';
      for (const part of parts) push(part);
      if (rest.length > MAX_LINE_CHARS * 4) { push(rest); partial.delete(stream); } else partial.set(stream, rest);
    },
    /** Finish unterminated lines once the process has ended. */
    flush() {
      for (const rest of partial.values()) if (rest.trim()) push(rest);
      partial.clear();
    },
    text: () => [...lines, ...[...partial.values()].map(rest => rest.replace(ESCAPES, '').replace(CONTROL, '')).filter(Boolean)].join('\n'),
  };
}
