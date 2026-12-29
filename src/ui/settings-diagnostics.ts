// Settings "Diagnostik" page: versions, CLI and database state, recent errors, and a report that
// is shown before it is saved. Nothing on this page sends anything anywhere.

import type { CliCheck, Diagnostics } from '../core/diagnostics/collect.js';
import { cliLine, formatReport, formatSummary, problemLine, storageLines } from '../core/diagnostics/report.js';
import { t } from '../core/i18n/index.js';
import { enableCopy } from './clipboard.js';
import { createUiButton } from './primitives.js';
import { settingsSection } from './settings-section.js';
import { setButtonBusy } from './spinner.js';

export interface DiagnosticsSettingsHandlers {
  collect: () => Promise<Diagnostics>;
  openLogFolder: (folder: string) => Promise<void>;
  /** Returns where the report was saved, ready to show. */
  saveReport: (report: string) => Promise<string>;
}

const SHOWN_PROBLEMS = 10;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function infoRow(label: string, value = '', error = false): HTMLElement {
  const row = element('div', 'form-field settings-row');
  const meta = element('div', 'settings-row-meta');
  meta.append(element('span', error ? 'form-label is-error' : 'form-label', label));
  row.append(meta);
  if (value) row.append(element('span', 'settings-diagnostics-value', value));
  return row;
}

function cliRow(cli: CliCheck): HTMLElement {
  const row = infoRow(cli.name, cli.status === 'ok' ? cli.version : t(`diagnostics.cli_${cli.status}`), cli.status === 'broken');
  if (cli.path) row.firstElementChild?.append(element('span', 'settings-row-desc', cli.path));
  row.title = cliLine(cli);
  return row;
}

export function createDiagnosticsSettings(handlers: DiagnosticsSettingsHandlers) {
  const el = element('div', 'settings-page settings-diagnostics');
  let sequence = 0;

  async function show(): Promise<void> {
    const current = ++sequence;
    el.replaceChildren(settingsSection(t('diagnostics.heading'), '', infoRow(t('diagnostics.collecting'))));
    try {
      const data = await handlers.collect();
      if (current === sequence) render(data);
    } catch {
      if (current === sequence) {
        el.replaceChildren(settingsSection(t('diagnostics.heading'), '', infoRow(t('diagnostics.failed'), '', true)));
      }
    }
  }

  function render(data: Diagnostics): void {
    const system = settingsSection(t('diagnostics.system'), '',
      infoRow('StasiunAI', data.appVersion),
      infoRow('macOS', data.macos || t('diagnostics.unknown')),
      ...data.clis.map(cliRow));
    const database = infoRow(t('diagnostics.database'), t(`diagnostics.db_${data.database.status}`),
      data.database.status === 'damaged' || data.database.status === 'unreadable');
    if (data.database.detail) database.firstElementChild?.append(element('span', 'settings-row-desc', data.database.detail));
    const sizes = infoRow(t('diagnostics.storage'));
    sizes.firstElementChild?.append(element('span', 'settings-row-desc', storageLines(data).join(' · ')));
    const problems = data.problems.slice(0, SHOWN_PROBLEMS).map(entry => {
      const row = element('div', 'form-field settings-diagnostics-problem', problemLine(entry));
      if (entry.level === 'error') row.classList.add('is-error');
      return row;
    });
    el.replaceChildren(
      system,
      settingsSection(t('diagnostics.data'), '', database, sizes),
      settingsSection(t('diagnostics.problems'), '', ...(problems.length ? problems : [infoRow(t('diagnostics.no_problems'))])),
      reportSection(data),
    );
  }

  function reportSection(data: Diagnostics): HTMLElement {
    const openFolder = createUiButton({ label: t('diagnostics.open_logs'), size: 'sm', variant: 'ghost' });
    const copy = createUiButton({ label: t('diagnostics.copy_summary'), size: 'sm', variant: 'ghost' });
    const exportReport = createUiButton({ label: t('diagnostics.export'), size: 'sm' });
    const actions = element('div', 'form-field settings-diagnostics-actions');
    actions.append(openFolder, copy, exportReport);

    const result = element('span', 'form-label');
    const resultRow = element('div', 'form-field');
    resultRow.append(result);
    resultRow.hidden = true;
    const say = (text: string, error = false) => {
      result.textContent = text;
      result.className = error ? 'form-label is-error' : 'form-label';
      resultRow.hidden = false;
    };

    enableCopy(copy, () => formatSummary(data));
    openFolder.addEventListener('click', () => {
      handlers.openLogFolder(data.logFolder).catch(() => say(t('diagnostics.open_failed'), true));
    });

    const report = formatReport(data);
    const preview = element('pre', 'settings-diagnostics-preview', report);
    preview.tabIndex = 0;
    preview.setAttribute('aria-label', t('diagnostics.preview_label'));
    const save = createUiButton({ label: t('diagnostics.save'), size: 'sm' });
    const cancel = createUiButton({ label: t('diagnostics.cancel'), size: 'sm', variant: 'ghost' });
    const confirm = element('div', 'form-field settings-diagnostics-actions');
    confirm.append(cancel, save);
    const review = element('div', 'form-field');
    review.append(element('p', 'settings-row-desc', t('diagnostics.preview_hint')), preview);
    review.hidden = true;
    confirm.hidden = true;

    const reviewing = (open: boolean) => {
      review.hidden = !open;
      confirm.hidden = !open;
      actions.hidden = open;
    };
    exportReport.addEventListener('click', () => { resultRow.hidden = true; reviewing(true); preview.focus(); });
    cancel.addEventListener('click', () => { reviewing(false); exportReport.focus(); });
    save.addEventListener('click', async () => {
      if (save.disabled) return;
      cancel.disabled = true;
      setButtonBusy(save, true, t('diagnostics.saving'));
      try {
        const path = await handlers.saveReport(report);
        reviewing(false);
        say(t('diagnostics.saved', { path }));
      } catch {
        say(t('diagnostics.save_failed'), true);
      }
      setButtonBusy(save, false);
      cancel.disabled = false;
    });

    return settingsSection(t('diagnostics.report'), t('diagnostics.report_desc'), actions, review, confirm, resultRow);
  }

  return { el, show };
}
