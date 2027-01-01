import { githubRepo, parseGitHubLink } from '../core/github-links.js';
import { t } from '../core/i18n/index.js';
import { lookupPullRequest, type ChatPullRequest } from '../core/pull-requests.js';
import type { createChatPullRequestStore } from '../core/store/chat-pull-requests.js';
import type { Platform } from '../platform/contract.js';
import { manageDialog } from './dialog-lifecycle.js';
import { createIcon } from './icons.js';
import { createUiButton, createUiTextField } from './primitives.js';
import type { Conversation } from './state.js';

export type ChatPullRequestStore = ReturnType<typeof createChatPullRequestStore>;

export function createChatPullRequestPanel({ shell, getStore, getPlatform, persistChat }: {
  shell: HTMLElement;
  getStore: () => ChatPullRequestStore | null;
  getPlatform: () => Platform | null;
  persistChat?: (conversation: Conversation) => Promise<void>;
}) {
  const el = document.createElement('div');
  el.className = 'panel-chat-pr';
  el.hidden = true;
  const link = createUiButton({ variant: 'ghost', className: 'panel-btn-ghost panel-chat-pr-link' });
  link.append(createIcon('git-pull-request', { size: 14 }), t('chat_pr.link'));
  const section = document.createElement('section');
  section.className = 'panel-launch-artifacts panel-chat-pr-list';
  section.hidden = true;
  const header = document.createElement('div');
  header.className = 'panel-chat-pr-header';
  const heading = document.createElement('h3');
  heading.id = 'workspace-pull-requests';
  heading.textContent = 'Pull Requests';
  section.setAttribute('aria-labelledby', heading.id);
  const refreshBtn = createUiButton({ variant: 'ghost', className: 'panel-icon-btn' });
  refreshBtn.title = t('chat_pr.refresh');
  refreshBtn.setAttribute('aria-label', refreshBtn.title);
  refreshBtn.append(createIcon('refresh', { size: 14 }));
  header.append(heading, refreshBtn);
  const rows = document.createElement('div');
  rows.className = 'panel-launch-tools';
  const status = document.createElement('p');
  status.className = 'panel-status-msg';
  status.setAttribute('role', 'status');
  status.hidden = true;
  section.append(header, rows);
  el.append(section, link, status);

  const dialog = document.createElement('dialog');
  dialog.className = 'stasiun-dialog panel-confirm-dialog';
  const title = document.createElement('h2');
  title.className = 'dialog-title';
  title.textContent = t('chat_pr.link');
  const form = document.createElement('form');
  const body = document.createElement('div');
  body.className = 'dialog-body';
  const label = document.createElement('label');
  label.textContent = t('chat_pr.url');
  const input = createUiTextField('url', 'panel-input');
  input.required = true;
  input.placeholder = 'https://github.com/owner/repo/pull/123';
  label.append(input);
  const error = document.createElement('p');
  error.className = 'panel-status-msg is-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  body.append(label, error);
  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  const cancel = createUiButton({ variant: 'secondary', label: t('chat_pr.cancel'), className: 'btn-secondary' });
  const submit = createUiButton({ variant: 'primary', type: 'submit', label: t('chat_pr.link'), className: 'btn-primary' });
  footer.append(cancel, submit);
  form.append(body, footer);
  dialog.append(title, form);
  shell.append(dialog);
  const dialogCtrl = manageDialog(dialog, title, submit, 'chat-pr-link-title');

  let conversation: Conversation | null = null;
  let chatId = '';
  let store: ChatPullRequestStore | null = null;
  let refreshSequence = 0;

  function setStatus(message: string) {
    status.textContent = message;
    status.hidden = !message;
  }

  function render(items: ChatPullRequest[]) {
    section.hidden = items.length === 0;
    rows.replaceChildren(...items.flatMap(item => {
      const ref = parseGitHubLink(item.url, 'pull');
      if (!ref) return [];
      const row = document.createElement('a');
      row.href = ref.url;
      row.target = '_blank';
      row.rel = 'noopener noreferrer';
      row.className = 'panel-launch-row panel-chat-pr-row';
      row.title = githubRepo(ref);
      const label = document.createElement('span');
      label.className = 'panel-launch-label';
      label.textContent = `#${item.number} ${item.title || githubRepo(ref)}`;
      const state = document.createElement('span');
      state.className = 'panel-chat-pr-state';
      state.dataset.state = item.state;
      state.textContent = t(`chat_pr.state.${item.state}`);
      row.append(createIcon('git-pull-request', { size: 16 }), label, state);
      return [row];
    }));
  }

  async function refresh({ sync = true, reportError = false, onlyNew = false } = {}) {
    const origin = chatId;
    const source = store;
    const sequence = ++refreshSequence;
    const current = () => sequence === refreshSequence;
    refreshBtn.disabled = true;
    if (!source || !origin) return;
    try {
      const items = await source.listChatPullRequests(origin);
      if (!current()) return;
      render(items);
      const platform = getPlatform();
      if (!sync || !platform) return;
      const refs = onlyNew ? items.filter(item => item.syncedAt === null) : items;
      let failed = false;
      for (let i = 0; i < refs.length && current(); i += 4) {
        await Promise.all(refs.slice(i, i + 4).map(async item => {
          try {
            const next = await lookupPullRequest(platform, item);
            await source.saveChatPullRequest(origin, next.url, next);
          } catch { failed = true; }
        }));
      }
      if (!current()) return;
      const updated = await source.listChatPullRequests(origin);
      if (!current()) return;
      render(updated);
      setStatus(failed && reportError ? t('chat_pr.offline') : '');
    } catch {
      if (current()) setStatus(t('chat_pr.storage_error'));
    } finally {
      if (current()) refreshBtn.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', () => { void refresh({ reportError: true }); });
  link.addEventListener('click', () => {
    if (!store || !conversation) return;
    input.value = '';
    error.hidden = true;
    submit.disabled = false;
    dialogCtrl.open(input);
  });
  cancel.addEventListener('click', () => dialogCtrl.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const source = store;
    const origin = conversation;
    const ref = parseGitHubLink(input.value.trim(), 'pull');
    if (!source || !origin || submit.disabled) return;
    if (!ref) {
      error.textContent = t('chat_pr.invalid');
      error.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      if (!origin.persisted) await persistChat?.(origin);
      await source.saveChatPullRequest(origin.id, ref.url);
      if (origin !== conversation || source !== store) return;
      submit.disabled = false;
      dialogCtrl.close();
      await refresh({ reportError: true });
    } catch {
      if (origin !== conversation || source !== store) return;
      error.textContent = t('chat_pr.storage_error');
      error.hidden = false;
      submit.disabled = false;
    }
  });

  return {
    el,
    setConversation(next: Conversation | null) {
      const source = getStore();
      const id = next?.persisted ? next.id : '';
      if (next === conversation && id === chatId && store === source) return;
      const switched = next !== conversation || store !== source;
      conversation = next;
      chatId = id;
      store = source;
      if (switched) {
        submit.disabled = false;
        dialogCtrl.close();
      }
      el.hidden = !source || !next || (!id && !persistChat);
      render([]);
      setStatus('');
      void refresh();
    },
    refreshNew(id: string) {
      if (id === chatId && id) void refresh({ onlyNew: true });
    },
    async recordCreated(source: ChatPullRequestStore, id: string, url: string, prTitle: string, originPath: string | null = null) {
      await source.saveChatPullRequest(id, url, { title: prTitle, state: 'open', originPath });
      if (id === chatId && source === store) void refresh({ onlyNew: true });
    },
  };
}
