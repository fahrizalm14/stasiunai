// Program and page output that goes into a prompt or a tool result: credentials masked, text clearly delimited.
import { SECRET_RE } from './memory/secrets.js';

const SECRETS = new RegExp(SECRET_RE.source, 'gi');
const PRIVATE_KEYS = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const URL_PASSWORD = /(:\/\/[^\s/:@]*:)[^\s/@]+@/g;

/** Mask values that look like credentials, keeping the label in front of them. */
export function maskSecrets(text: string, hidden: string): string {
  return text
    .replace(PRIVATE_KEYS, () => hidden)
    .replace(URL_PASSWORD, (_, start: string) => `${start}${hidden}@`)
    .split('\n')
    .map(line => line.replace(SECRETS, match => `${/^[a-z_-]+["']?\s*[:=]\s*/i.exec(match)?.[0] ?? ''}${hidden}`))
    .join('\n');
}

/** Put text between markers it cannot contain itself, so it never looks like it comes from the user. */
export function markedLines(name: string, text: string): string[] {
  let marker = name;
  for (let n = 2; text.includes(marker); n += 1) marker = `${name}-${n}`;
  return [`<${marker}>`, text, `</${marker}>`];
}
