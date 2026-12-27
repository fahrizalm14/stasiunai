// Log viewer of the running servers. Output is untrusted text and is only written through textContent.

import type { DevServers, ServerView } from '../core/dev-server/manager.js';
import { t } from '../core/i18n/index.js';
import { createDialogShell, dialogButton } from './dev-server-dialogs.js';
import { manageDialog } from './dialog-lifecycle.js';

const REFRESH_MS = 150;

export function createServerLogDialog(
  host: HTMLElement,
  servers: Pick<DevServers, 'list' | 'log' | 'onChange'>,
  labelOf: (folder: string, server: ServerView) => string,
  fix: { available: (folder: string) => boolean; ask: (folder: string, server: ServerView) => void },
) {
  const { dialog, title, body, footer } = createDialogShell(host, 'dev-server-log');
  const tabs = document.createElement('div');
  tabs.className = 'dev-server-log-tabs';
  const output = document.createElement('pre');
  output.className = 'dev-server-log-output';
  output.tabIndex = 0;
  const closeBtn = dialogButton('btn-secondary');
  const fixBtn = dialogButton('btn-primary');
  footer.append(closeBtn, fixBtn);
  dialog.append(title, tabs, body, output, footer);
  const ctrl = manageDialog(dialog, title, closeBtn, 'dev-server-log-title');

  let folder = '';
  let selected = '';
  let asked: ServerView | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | null = null;

  function renderTabs() {
    const items = servers.list(folder);
    if (!items.some(item => item.id === selected)) selected = items[0]?.id ?? '';
    tabs.hidden = items.length < 2;
    // Buttons are kept while the set of servers is the same, so keyboard focus survives a status change.
    const key = JSON.stringify(items.map(item => item.id));
    if (tabs.dataset.key !== key) {
      tabs.dataset.key = key;
      tabs.replaceChildren(...items.map(item => {
        const button = dialogButton('dev-server-chip');
        button.dataset.id = item.id;
        button.textContent = labelOf(folder, item);
        button.addEventListener('click', () => { selected = item.id; render(true); });
        return button;
      }));
    }
    for (const button of tabs.querySelectorAll<HTMLElement>('.dev-server-chip')) {
      button.setAttribute('aria-pressed', String(button.dataset.id === selected));
    }
    const current = items.find(item => item.id === selected);
    fixBtn.hidden = !current || !fix.available(folder);
    body.textContent = current ? `${current.command} · ${t(`dev_server.status_${current.status}`)}` : '';
  }

  function render(toEnd = false) {
    clearTimeout(timer);
    timer = undefined;
    renderTabs();
    const text = servers.log(folder, selected) || t('dev_server.log_empty');
    if (text !== output.textContent) {
      // Keep the reader's position unless the end was already in view.
      const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
      output.textContent = text;
      if (atEnd) toEnd = true;
    }
    if (toEnd) output.scrollTop = output.scrollHeight;
  }

  closeBtn.addEventListener('click', () => ctrl.close());
  fixBtn.addEventListener('click', () => {
    asked = servers.list(folder).find(item => item.id === selected) ?? null;
    ctrl.close();
  });
  dialog.addEventListener('close', () => {
    unsubscribe?.();
    unsubscribe = null;
    clearTimeout(timer);
    timer = undefined;
    // Only now: closing gives focus back to the opener, and the draft needs it after that.
    const server = asked;
    asked = null;
    if (server) fix.ask(folder, server);
  });

  return (nextFolder: string, id = '') => {
    folder = nextFolder;
    selected = id;
    title.textContent = t('dev_server.log_title');
    closeBtn.textContent = t('dev_server.close');
    fixBtn.textContent = t('dev_server.ask_fix');
    output.setAttribute('aria-label', t('dev_server.log_title'));
    unsubscribe ??= servers.onChange(() => { timer ??= setTimeout(render, REFRESH_MS); });
    ctrl.open(output);
    render(true);
  };
}
