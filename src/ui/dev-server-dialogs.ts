// Dialogs of the Run feature: confirm or edit the commands, and decide what happens to another folder's servers.

import { checkServer, MAX_SERVERS } from '../core/dev-server/config.js';
import type { DetectedServer, ServerCommand } from '../core/dev-server/detect.js';
import { t } from '../core/i18n/index.js';
import { manageDialog } from './dialog-lifecycle.js';
import { createUiButton } from './primitives.js';

export function dialogButton(className: string, type: 'button' | 'submit' = 'button') {
  const button = document.createElement('button');
  button.type = type;
  button.className = className;
  return button;
}

/** Empty modal with the shared look. The caller fills the body and the footer. */
export function createDialogShell(host: HTMLElement, className: string) {
  const dialog = document.createElement('dialog');
  dialog.className = `stasiun-dialog editor-modal-dialog ${className}`;
  const title = document.createElement('h2');
  title.className = 'dialog-title';
  const body = document.createElement('p');
  body.className = 'dialog-body';
  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  host.appendChild(dialog);
  return { dialog, title, body, footer };
}

interface Row {
  el: HTMLElement;
  use: HTMLInputElement;
  dir: HTMLInputElement;
  command: HTMLInputElement;
}

export interface EditRequest {
  detected: readonly DetectedServer[];
  /** Commands chosen before. Empty on the first run. */
  saved: readonly ServerCommand[];
  submitLabel: string;
}

/** Ask which commands to run. Resolves to null when the dialog is dismissed. */
export function createServerEditDialog(host: HTMLElement) {
  const { dialog, title, body, footer } = createDialogShell(host, 'dev-server-edit');
  const form = document.createElement('form');
  form.className = 'editor-modal-form';
  form.noValidate = true;
  const list = document.createElement('div');
  list.className = 'dev-server-rows';
  const addBtn = createUiButton({ label: ' ', variant: 'ghost', size: 'sm', icon: 'plus', className: 'dev-server-add' });
  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.setAttribute('role', 'alert');
  const cancelBtn = dialogButton('btn-secondary');
  const submitBtn = dialogButton('btn-primary', 'submit');
  footer.append(cancelBtn, submitBtn);
  form.append(list, addBtn, error, footer);
  dialog.append(title, body, form);
  const ctrl = manageDialog(dialog, title, submitBtn, 'dev-server-edit-title');

  let rows: Row[] = [];
  let settle: ((servers: ServerCommand[] | null) => void) | null = null;

  function showError(message: string) {
    error.textContent = message;
    error.hidden = !message;
  }

  function addRow({ dir, command }: ServerCommand, checked: boolean, script = '') {
    const el = document.createElement('div');
    el.className = 'dev-server-row';
    const use = document.createElement('input');
    use.type = 'checkbox';
    use.checked = checked;
    use.setAttribute('aria-label', t('dev_server.use'));
    const field = (value: string, key: string, placeholder: string) => {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'panel-input';
      input.value = value;
      input.placeholder = placeholder;
      input.spellcheck = false;
      input.setAttribute('autocapitalize', 'off');
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('aria-label', t(key));
      return input;
    };
    const row: Row = {
      el, use,
      dir: field(dir, 'dev_server.dir', t('dev_server.dir_root')),
      command: field(command, 'dev_server.command', 'npm run dev'),
    };
    el.append(use, row.dir, row.command);
    if (script) {
      const hint = document.createElement('span');
      hint.className = 'dev-server-script';
      hint.textContent = script;
      hint.title = script;
      el.append(hint);
    }
    list.append(el);
    rows.push(row);
    addBtn.disabled = rows.length >= MAX_SERVERS * 2;
    return row;
  }

  function readRows(): ServerCommand[] {
    const servers = new Map<string, ServerCommand>();
    for (const row of rows.filter(item => item.use.checked)) {
      if (!row.command.value.trim()) throw new Error(t('dev_server.error_empty'));
      const server = checkServer(row.dir.value, row.command.value);
      servers.set(JSON.stringify([server.dir, server.command]), server);
    }
    if (!servers.size) throw new Error(t('dev_server.error_none'));
    if (servers.size > MAX_SERVERS) throw new Error(t('dev_server.error_many', { max: MAX_SERVERS }));
    return [...servers.values()];
  }

  function finish(servers: ServerCommand[] | null) {
    const done = settle;
    settle = null;
    done?.(servers);
  }

  addBtn.addEventListener('click', () => addRow({ dir: '', command: '' }, true).command.focus());
  cancelBtn.addEventListener('click', () => ctrl.close());
  dialog.addEventListener('close', () => finish(null));
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      finish(readRows());
      ctrl.close();
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  return ({ detected, saved, submitLabel }: EditRequest) => new Promise<ServerCommand[] | null>(resolve => {
    finish(null);
    settle = resolve;
    rows = [];
    list.replaceChildren();
    showError('');
    title.textContent = t(saved.length ? 'dev_server.edit_title' : 'dev_server.confirm_title');
    const found = saved.length || detected.length;
    body.textContent = t(found ? 'dev_server.confirm_body' : 'dev_server.not_found');
    const label = addBtn.querySelector('.ui-btn-label');
    if (label) label.textContent = t('dev_server.add');
    cancelBtn.textContent = t('dev_server.cancel');
    submitBtn.textContent = submitLabel;

    const same = (a: ServerCommand, b: ServerCommand) => a.dir === b.dir && a.command === b.command;
    for (const item of saved) addRow(item, true, detected.find(other => same(item, other))?.script);
    for (const item of detected.filter(other => !saved.some(chosen => same(chosen, other)))) {
      addRow(item, !saved.length && item.suggested, item.script);
    }
    if (!rows.length) addRow({ dir: '', command: '' }, true);
    ctrl.open(found ? submitBtn : rows[0].command);
  });
}

export type ConflictChoice = 'cancel' | 'both' | 'only';

/** Another folder already runs servers: keep both, or stop the other one first. */
export function createServerConflictDialog(host: HTMLElement) {
  const { dialog, title, body, footer } = createDialogShell(host, 'dev-server-conflict');
  const cancelBtn = dialogButton('btn-secondary');
  const bothBtn = dialogButton('btn-secondary');
  const onlyBtn = dialogButton('btn-primary');
  footer.append(cancelBtn, bothBtn, onlyBtn);
  dialog.append(title, body, footer);
  const ctrl = manageDialog(dialog, title, onlyBtn, 'dev-server-conflict-title');

  let settle: ((choice: ConflictChoice) => void) | null = null;
  const finish = (choice: ConflictChoice) => {
    const done = settle;
    settle = null;
    done?.(choice);
    ctrl.close();
  };
  dialog.addEventListener('close', () => finish('cancel'));
  cancelBtn.addEventListener('click', () => finish('cancel'));
  bothBtn.addEventListener('click', () => finish('both'));
  onlyBtn.addEventListener('click', () => finish('only'));

  return (current: string, others: string) => new Promise<ConflictChoice>(resolve => {
    settle?.('cancel');
    settle = resolve;
    title.textContent = t('dev_server.conflict_title', { others });
    body.textContent = t('dev_server.conflict_body', { current, others });
    cancelBtn.textContent = t('dev_server.cancel');
    bothBtn.textContent = t('dev_server.conflict_both');
    onlyBtn.textContent = t('dev_server.conflict_only');
    ctrl.open(onlyBtn);
  });
}
