// Turns error text into something safe to keep in a local log: metadata only, never content.
import { sanitizeErrorMessage } from '../agents/turn-errors.js';
import { SECRET_RE } from '../memory/secrets.js';

const MESSAGE_LIMIT = 400;
const STACK_FRAMES = 30;
const FRAME_LIMIT = 300;
const MIN_OMIT_LENGTH = 6;

const SECRETS = new RegExp(SECRET_RE.source, SECRET_RE.flags.includes('g') ? SECRET_RE.flags : `${SECRET_RE.flags}g`);
const QUOTED = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
// V8 frames ("at fn (url:1:2)") and WebKit frames ("fn@url:1:2"); message lines match neither.
const FRAME = /^(\s*at\s.+|.{0,120}@(\S+:\d+:\d+|\[native code\]))$/;

/** Removes credentials, environment values and the user's home folder from one line. */
export function scrub(text: string): string {
  return sanitizeErrorMessage(String(text).replace(SECRETS, '[disensor]'), Number.MAX_SAFE_INTEGER)
    .replace(/\b([A-Z][A-Z0-9_]{2,})=("[^"]*"|'[^']*'|\S+)/g, '$1=…')
    .replace(/(\w+:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1…@')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, '$1?…')
    .replace(/\/(?:Users|home)\/[^/\s"'`:]+/g, '~');
}

/**
 * First line of an error message, without quoted prose and without any of the `omit` texts
 * (for example the prompt of the failed turn).
 */
export function redactMessage(value: unknown, omit: readonly string[] = []): string {
  let text = String(value ?? '');
  for (const secret of omit) {
    for (const line of secret.split('\n')) {
      const part = line.trim();
      if (part.length >= MIN_OMIT_LENGTH) text = text.split(part).join('…');
    }
  }
  const json = /JSON/i.test(text);
  const line = text.trim().split('\n', 1)[0] ?? '';
  const redacted = scrub(line.slice(0, MESSAGE_LIMIT * 4))
    // Parse errors and CLI errors quote their input; keep only short identifiers.
    .replace(QUOTED, (match, quote: string, body: string) => (
      json || /\s/.test(body) || body.length > 80 ? `${quote}…${quote}` : match
    ))
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '…@…');
  return redacted.length > MESSAGE_LIMIT ? `${redacted.slice(0, MESSAGE_LIMIT - 1)}…` : redacted;
}

/** Keeps only the call frames of a stack, so message text embedded in it is dropped. */
export function redactStack(stack: unknown): string {
  return String(stack ?? '').split('\n')
    .filter(line => FRAME.test(line))
    .slice(0, STACK_FRAMES)
    .map(line => scrub(line.trim()).slice(0, FRAME_LIMIT))
    .join('\n');
}
