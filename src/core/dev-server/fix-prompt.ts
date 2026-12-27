// Draft prompt that asks an agent to fix a dev server. The user reviews it in the composer before sending.

import { t } from '../i18n/index.js';
import { SECRET_RE } from '../memory/secrets.js';

const MAX_LINES = 120;
const MAX_CHARS = 8000;
const SECRETS = new RegExp(SECRET_RE.source, 'gi');
const PRIVATE_KEYS = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const URL_PASSWORD = /(:\/\/[^\s/:@]*:)[^\s/@]+@/g;

export interface BrokenServer {
  name: string;
  folder: string;
  command: string;
  log: string;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Mask values that look like credentials, keeping the label in front of them. */
function maskSecrets(text: string) {
  const hidden = t('dev_server.prompt.hidden');
  return text
    .replace(PRIVATE_KEYS, () => hidden)
    .replace(URL_PASSWORD, (_, start: string) => `${start}${hidden}@`)
    .split('\n')
    .map(line => line.replace(SECRETS, match => `${/^[a-z_-]+["']?\s*[:=]\s*/i.exec(match)?.[0] ?? ''}${hidden}`))
    .join('\n');
}

/** The end of the log, where the error usually is, cut at a line start when possible. */
function lastPart(log: string) {
  const full = log.trimEnd();
  const text = maskSecrets(full.split('\n').slice(-MAX_LINES).join('\n'));
  if (text.length <= MAX_CHARS) return { text, cut: full.split('\n').length > MAX_LINES };
  const tail = text.slice(-MAX_CHARS);
  const lineStart = tail.indexOf('\n') + 1;
  return { text: tail.slice(lineStart).replace(/^[\uDC00-\uDFFF]/, ''), cut: true };
}

/** Each log sits between markers it cannot contain itself, so its text never looks like it comes from the user. */
export function serverFixPrompt(servers: readonly BrokenServer[]): string {
  const lines = [t('dev_server.prompt.intro'), t('dev_server.prompt.data_note')];
  for (const server of servers) {
    const { text, cut } = lastPart(server.log);
    let marker = 'server-log';
    for (let n = 2; text.includes(marker); n += 1) marker = `server-log-${n}`;
    lines.push(
      '',
      `Server: ${oneLine(server.name)}`,
      `${t('dev_server.prompt.folder')}: ${oneLine(server.folder)}`,
      `${t('dev_server.command')}: ${oneLine(server.command)}`,
      t(cut ? 'dev_server.prompt.log_end' : 'dev_server.prompt.log'),
      `<${marker}>`,
      text || t('dev_server.log_empty'),
      `</${marker}>`,
    );
  }
  return lines.join('\n');
}
