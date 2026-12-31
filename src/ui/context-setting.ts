// Read-only context log in settings.

import { getLocale, t } from '../core/i18n/index.js';
import type { LogEntry } from '../core/log/logger.js';
import { getAgentLabel } from './agents.js';
import { settingsSection } from './settings-section.js';

export interface ContextSettingsHandlers {
  readLog: () => Promise<LogEntry[]>;
}

function text(className: string, value: string): HTMLElement {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = value;
  return el;
}

function logRow(entry: LogEntry): HTMLElement {
  const count = (value?: number) => (value === undefined ? '-' : value.toLocaleString(getLocale()));
  const row = document.createElement('div');
  row.className = 'form-field settings-row';
  const meta = document.createElement('div');
  meta.className = 'settings-row-meta';
  const title = [t(`context.log.${entry.contextMode === 'off' ? 'off' : 'on'}`), getAgentLabel(entry.agent ?? ''), entry.model,
    new Date(entry.time).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' })];
  meta.append(text('form-label', title.filter(Boolean).join(' · ')));
  if (entry.sentTotal !== undefined) {
    meta.append(text('settings-row-desc', t('context.log.sent', {
      total: count(entry.sentTotal), instructions: count(entry.sentInstructions), context: count(entry.sentContext),
      extensions: count(entry.sentExtensions), session: count(entry.sentSession),
    })));
  }
  meta.append(text('settings-row-desc', t('context.log.usage', {
    input: count(entry.inputTokens), cache: count(entry.cacheReadTokens), output: count(entry.outputTokens),
  })));
  row.append(meta);
  return row;
}

export function createContextSettings(handlers: ContextSettingsHandlers) {
  const el = document.createElement('div');
  el.className = 'settings-page';
  let sequence = 0;

  async function sync(available: boolean): Promise<void> {
    const current = ++sequence;
    el.hidden = !available;
    if (!available) return;
    const entries = await handlers.readLog().catch((): LogEntry[] => []);
    if (current === sequence) render(entries);
  }

  function render(entries: LogEntry[]): void {
    el.replaceChildren(
      settingsSection(t('context.log.heading'), t('context.log.desc'),
        ...(entries.length ? entries.map(logRow) : [text('form-field settings-row-desc', t('context.log.empty'))])),
    );
  }

  return { el, sync };
}
