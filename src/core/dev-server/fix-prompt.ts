// Draft prompt that asks an agent to fix a dev server. The user reviews it in the composer before sending.

import { t } from '../i18n/index.js';
import { markedLines, maskSecrets } from '../untrusted-text.js';

const MAX_LINES = 60;
const MAX_CHARS = 4000;

export interface BrokenServer {
  name: string;
  folder: string;
  command: string;
  log: string;
}

/** Console errors of the page shown in the chat's Browser. */
export interface PageErrors {
  url: string;
  /** Already masked, see `consoleErrors`. */
  errors: string;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The end of the log, where the error usually is, cut at a line start when possible. */
function lastPart(log: string) {
  const full = log.trimEnd();
  const lines = full.split('\n');
  const text = maskSecrets(lines.slice(-MAX_LINES).join('\n'), t('dev_server.prompt.hidden'));
  if (text.length <= MAX_CHARS) return { text, cut: lines.length > MAX_LINES };
  const tail = text.slice(-MAX_CHARS);
  const lineStart = tail.indexOf('\n') + 1;
  return { text: tail.slice(lineStart).replace(/^[\uDC00-\uDFFF]/, ''), cut: true };
}

export function serverFixPrompt(servers: readonly BrokenServer[], page: PageErrors | null = null): string {
  const lines = [t('dev_server.prompt.intro'), t('dev_server.prompt.data_note')];
  for (const server of servers) {
    const { text, cut } = lastPart(server.log);
    lines.push(
      '',
      `Server: ${oneLine(server.name)}`,
      `${t('dev_server.prompt.folder')}: ${oneLine(server.folder)}`,
      `${t('dev_server.command')}: ${oneLine(server.command)}`,
      t(cut ? 'dev_server.prompt.log_end' : 'dev_server.prompt.log'),
      ...markedLines('server-log', text || t('dev_server.log_empty')),
    );
  }
  if (page?.errors) {
    lines.push('', t('dev_server.prompt.console', { url: oneLine(page.url) }), ...markedLines('console-errors', page.errors));
  }
  return lines.join('\n');
}
