// Settings switch for tool results in agent-switch summaries, with a log of recent turns.
// The CLI session, summaries, app instructions, memory, skills, MCP and permission rules are not part of this switch.

import { getLocale, t } from '../core/i18n/index.js';
import type { LogEntry } from '../core/log/logger.js';
import { getAgentLabel } from './agents.js';
import { createUiSwitch } from './primitives.js';
import { settingsSection } from './settings-section.js';

export interface ContextSettingsHandlers {
  getEnabled: () => Promise<boolean>;
  setEnabled: (enabled: boolean) => Promise<void>;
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
    const [enabled, entries] = await Promise.all([
      handlers.getEnabled().catch(() => null), handlers.readLog().catch((): LogEntry[] => []),
    ]);
    if (current === sequence) render(enabled, entries);
  }

  function render(enabled: boolean | null, entries: LogEntry[]): void {
    const error = text('form-label is-error', t('context.app.failed'));
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const control = createUiSwitch({
      id: 'set-app-context', checked: enabled !== false, disabled: enabled === null, ariaLabel: t('context.app.label'),
      onChange(next) {
        error.hidden = true;
        control.disabled = true;
        handlers.setEnabled(next).catch(() => {
          control.checked = !next;
          error.hidden = false;
        }).finally(() => { control.disabled = false; });
      },
    });
    const meta = document.createElement('div');
    meta.className = 'settings-row-meta';
    meta.append(text('form-label', t('context.app.label')), text('settings-row-desc', t('context.app.hint')), error);
    const row = document.createElement('div');
    row.className = 'form-field settings-row';
    row.append(meta, control.el);
    el.replaceChildren(
      settingsSection(t('context.app.heading'), t('context.app.desc'), row),
      settingsSection(t('context.log.heading'), t('context.log.desc'),
        ...(entries.length ? entries.map(logRow) : [text('form-field settings-row-desc', t('context.log.empty'))])),
    );
  }

  return { el, sync };
}
