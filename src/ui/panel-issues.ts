import { createUiButton, createUiElement as node } from './primitives.js';
// Issue tab: GitHub issues of the chat's repo, with a preview. Reads only when shown or refreshed.
// Issue content is written with textContent or as sanitized Markdown, never innerHTML.

import { ISSUE_LIMIT, listIssues, viewIssue, type IssueDetail, type IssueLabel, type IssueSummary } from '../core/issues.js';
import { githubRepo, parseGitHubLink, type GitHubReference } from '../core/github-links.js';
import { t } from '../core/i18n/index.js';
import type { Platform } from '../platform/contract.js';
import { createDebouncer } from './debounce.js';
import { createIcon } from './icons.js';
import type { IconName } from './primitives.js';
import { createMarkdownView } from './markdown.js';
import { panelLabel } from './panel-language.js';
import { formatRelativeTime } from './time.js';

interface IssueConversation {
  worktree?: { repo?: string } | null;
  cwd?: string;
}

const SEARCH_DELAY_MS = 400;
const MAX_COMMENTS = 30;


function iconButton(icon: IconName, key: string): HTMLButtonElement {
  const button = node('button', 'panel-icon-btn');
  button.type = 'button';
  panelLabel(button, 'title', key);
  panelLabel(button, 'aria-label', key);
  button.append(createIcon(icon, { size: 14 }));
  return button;
}

function labelPills(labels: IssueLabel[]): HTMLSpanElement {
  const group = node('span', 'issue-labels');
  for (const label of labels) {
    const pill = node('span', 'issue-label');
    const dot = node('span', 'issue-label-dot');
    // listIssues only lets six hex digits through.
    if (label.color) dot.style.backgroundColor = `#${label.color}`;
    pill.append(dot, node('span', 'issue-label-name', label.name));
    group.append(pill);
  }
  return group;
}

const joinMeta = (parts: Array<string | false>): string => parts.filter(Boolean).join(' · ');

function markdown(body: string): HTMLElement {
  const view = createMarkdownView();
  view.update(body.trim() || t('panel.issues.no_body'));
  return view.host;
}

function failureText({ kind, detail }: { kind: string; detail?: string }): string {
  return [t(`panel.issues.error_${kind}`), detail].filter(Boolean).join(' ');
}

export interface IssuesTabDeps<C extends IssueConversation = IssueConversation> {
  getPlatform: () => Platform | null;
  onWorkOnIssue?: (issue: IssueDetail, conv: C | null) => Promise<unknown> | unknown;
  onAddIssue?: (issue: IssueDetail) => boolean;
}

export function createIssuesTab<C extends IssueConversation = IssueConversation>(
  container: HTMLElement,
  { getPlatform, onWorkOnIssue, onAddIssue }: IssuesTabDeps<C>,
) {
  container.className = 'panel-tab-view panel-issues';

  // List view
  const listView = node('div', 'issue-view');
  const toolbar = node('div', 'panel-toolbar');
  const states = node('div', 'issue-states');
  states.setAttribute('role', 'group');
  panelLabel(states, 'aria-label', 'panel.issues.state');
  const stateButtons = new Map<'open' | 'closed', HTMLButtonElement>();
  for (const state of ['open', 'closed'] as const) {
    const button = node('button', 'issue-state-btn');
    button.type = 'button';
    panelLabel(button, 'textContent', `panel.issues.${state}`);
    button.addEventListener('click', () => {
      if (filter.state === state) return;
      filter.state = state;
      void load();
    });
    stateButtons.set(state, button);
    states.append(button);
  }
  const count = node('span', 'panel-toolbar-note');
  const reload = iconButton('refresh', 'panel.issues.reload');
  // The count sits beside refresh so it does not read as the closed total.
  const actions = node('div', 'panel-toolbar-actions');
  actions.append(count, reload);
  toolbar.append(states, actions);

  const searchRow = node('form', 'issue-search');
  searchRow.setAttribute('role', 'search');
  const search = node('input', 'panel-input');
  search.type = 'search';
  search.spellcheck = false;
  panelLabel(search, 'placeholder', 'panel.issues.search');
  panelLabel(search, 'aria-label', 'panel.issues.search');
  searchRow.append(search);

  const status = node('div', 'panel-empty');
  status.setAttribute('role', 'status');
  const list = node('div', 'issue-list');
  list.setAttribute('role', 'list');
  listView.append(toolbar, searchRow, status, list);

  // Preview
  const detailView = node('section', 'issue-view');
  panelLabel(detailView, 'aria-label', 'panel.issues.preview');
  const detailBar = node('div', 'panel-toolbar');
  const back = iconButton('chevron-left', 'panel.issues.back');
  const detailTitle = node('span', 'panel-toolbar-title');
  const detailGroup = node('div', 'panel-toolbar-group');
  detailGroup.append(back, detailTitle);
  const external = node('a', 'panel-icon-btn');
  external.target = '_blank';
  external.rel = 'noopener noreferrer';
  panelLabel(external, 'title', 'panel.issues.external');
  panelLabel(external, 'aria-label', 'panel.issues.external');
  const externalLabel = node('span');
  panelLabel(externalLabel, 'textContent', 'panel.issues.external');
  external.append(createIcon('external-link', { size: 14 }), externalLabel);
  detailBar.append(detailGroup, external);
  const detailStatus = node('div', 'panel-empty');
  detailStatus.setAttribute('role', 'status');
  const detailBody = node('div', 'issue-detail');
  const detailFoot = node('div', 'issue-foot');
  const work = node('button', 'panel-btn-primary issue-work');
  work.type = 'button';
  panelLabel(work, 'textContent', 'panel.issues.work');
  const add = createUiButton({ variant: 'primary', className: 'panel-btn-primary issue-add' });
  panelLabel(add, 'textContent', 'panel.issues.add');
  detailFoot.append(work, add);
  detailView.append(detailBar, detailStatus, detailBody, detailFoot);

  container.replaceChildren(listView, detailView);

  const filter: { state: 'open' | 'closed'; search: string } = { state: 'open', search: '' };
  let conv: C | null = null;
  let folder = '';
  let loaded = false;
  let listToken = 0;
  let detailToken = 0;
  let current: IssueDetail | null = null;
  let linkedDetail = false;
  let openedFrom: HTMLElement | null = null;

  function setStatus(target: HTMLElement, message: string, isError = false) {
    target.textContent = message;
    target.classList.toggle('is-error', isError);
    target.hidden = !message;
  }

  function usablePlatform(): Platform | null {
    const platform = getPlatform();
    return platform && platform.kind !== 'fake' ? platform : null;
  }

  function syncStates() {
    for (const [state, button] of stateButtons) {
      button.setAttribute('aria-pressed', String(state === filter.state));
      button.classList.toggle('is-active', state === filter.state);
    }
  }

  async function load() {
    const token = ++listToken;
    searchDelay.cancel();
    filter.search = search.value.trim();
    syncStates();
    list.replaceChildren();
    count.textContent = '';
    loaded = false;
    const platform = usablePlatform();
    if (!platform) {
      setStatus(status, t('panel.issues.unavailable'));
      return;
    }
    loaded = true;
    setStatus(status, t('panel.issues.loading'));
    reload.disabled = true;
    let result: Awaited<ReturnType<typeof listIssues>>;
    try {
      result = await listIssues(platform, folder, filter);
    } catch (error) {
      result = { kind: 'error', detail: error instanceof Error ? error.message : '' };
    }
    if (token !== listToken) return;
    reload.disabled = false;
    if (result.kind !== 'ok') {
      // The next visit tries again, for example after `gh auth login`.
      loaded = false;
      setStatus(status, failureText(result), true);
      return;
    }
    const { issues, truncated } = result;
    setStatus(status, issues.length ? '' : t(filter.search ? 'panel.issues.no_match' : `panel.issues.empty_${filter.state}`));
    if (issues.length) count.textContent = truncated ? t('panel.issues.count_more', { count: ISSUE_LIMIT }) : String(issues.length);
    list.append(...issues.map(buildRow));
  }

  function buildRow(issue: IssueSummary): HTMLDivElement {
    const item = node('div', 'issue-item');
    item.setAttribute('role', 'listitem');
    const button = node('button', 'issue-row');
    button.type = 'button';
    button.append(
      node('span', 'issue-title', issue.title),
      node('span', 'issue-meta', joinMeta([`#${issue.number}`, issue.author, formatRelativeTime(issue.createdAt)])),
    );
    if (issue.labels.length) button.append(labelPills(issue.labels));
    button.addEventListener('click', () => {
      openedFrom = button;
      void openIssue(issue);
    });
    item.append(button);
    return item;
  }

  function showDetail(visible: boolean) {
    listView.hidden = visible;
    detailView.hidden = !visible;
  }

  function closeDetail() {
    detailToken += 1;
    current = null;
    linkedDetail = false;
    detailBody.replaceChildren();
    showDetail(false);
  }

  async function openIssue(summary: Pick<IssueSummary, 'number' | 'url'>, reference?: GitHubReference) {
    const token = ++detailToken;
    current = null;
    linkedDetail = Boolean(reference);
    const repo = reference ?? parseGitHubLink(summary.url, 'issues');
    detailTitle.textContent = repo ? `${githubRepo(repo)} #${summary.number}` : `#${summary.number}`;
    if (repo || summary.url.startsWith('https://')) {
      external.href = summary.url;
      external.hidden = false;
    } else {
      external.removeAttribute('href');
      external.hidden = true;
    }
    detailBody.replaceChildren();
    detailFoot.hidden = true;
    setStatus(detailStatus, t('panel.issues.loading'));
    showDetail(true);
    if (!reference) back.focus();
    let result: Awaited<ReturnType<typeof viewIssue>>;
    try {
      const platform = usablePlatform();
      if (!platform) throw new Error(t('panel.issues.unavailable'));
      result = await viewIssue(platform, folder, summary.number, reference);
    } catch (error) {
      result = { kind: 'error', detail: error instanceof Error ? error.message : '' };
    }
    if (token !== detailToken) return;
    if (result.kind !== 'ok') {
      setStatus(detailStatus, failureText(result), true);
      return;
    }
    setStatus(detailStatus, '');
    current = result.issue;
    renderIssue(current);
    work.hidden = !onWorkOnIssue || linkedDetail;
    add.hidden = !onAddIssue || !parseGitHubLink(current.url, 'issues');
    detailFoot.hidden = work.hidden && add.hidden;
  }

  function renderIssue(issue: IssueDetail) {
    const meta = joinMeta([t(`panel.issues.${issue.open ? 'open' : 'closed'}`), issue.author, formatRelativeTime(issue.createdAt)]);
    detailBody.replaceChildren(node('h3', 'issue-detail-title', issue.title), node('p', 'issue-meta', meta));
    if (issue.labels.length) detailBody.append(labelPills(issue.labels));
    detailBody.append(markdown(issue.body));
    if (!issue.comments.length) return;
    const shown = issue.comments.slice(-MAX_COMMENTS);
    detailBody.append(node('h4', 'issue-comments-title', shown.length < issue.comments.length
      ? t('panel.issues.comments_latest', { shown: shown.length, count: issue.comments.length })
      : t('panel.issues.comments', { count: issue.comments.length })));
    for (const comment of shown) {
      const article = node('article', 'issue-comment');
      article.append(
        node('p', 'issue-meta', joinMeta([comment.author, formatRelativeTime(comment.createdAt)])),
        markdown(comment.body),
      );
      detailBody.append(article);
    }
  }

  const searchDelay = createDebouncer(() => {
    if (search.value.trim() !== filter.search) void load();
  }, SEARCH_DELAY_MS);
  search.addEventListener('input', () => searchDelay.run());
  searchRow.addEventListener('submit', event => {
    event.preventDefault();
    void load();
  });
  reload.addEventListener('click', () => { void load(); });
  back.addEventListener('click', () => {
    closeDetail();
    if (!loaded) void load();
    (openedFrom ?? search).focus();
  });
  add.addEventListener('click', () => {
    if (current) onAddIssue?.(current);
  });
  work.addEventListener('click', async () => {
    if (!current || work.disabled) return;
    work.disabled = true;
    try {
      await onWorkOnIssue?.(current, conv);
    } finally {
      work.disabled = false;
    }
  });

  syncStates();
  setStatus(status, '');
  showDetail(false);

  return {
    /** Another folder means another repo: forget the old list. It loads again once the tab is shown. */
    setConversation(next: C | null, repository?: string) {
      if (next !== conv && linkedDetail) closeDetail();
      conv = next;
      const nextFolder = repository || next?.worktree?.repo || next?.cwd || '~';
      if (nextFolder === folder) return;
      folder = nextFolder;
      listToken += 1;
      loaded = false;
      searchDelay.cancel();
      search.value = '';
      reload.disabled = false;
      list.replaceChildren();
      count.textContent = '';
      setStatus(status, '');
      closeDetail();
    },
    onShow() {
      if (!linkedDetail && !loaded) void load();
    },
    openReference(reference: GitHubReference) {
      openedFrom = null;
      return openIssue(reference, reference);
    },
    pick() {
      closeDetail();
      if (!loaded) void load();
      search.focus();
    },
  };
}
