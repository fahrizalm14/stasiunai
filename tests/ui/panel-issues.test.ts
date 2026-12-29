import { expect, test } from 'bun:test';
import { requireAll, requireElement, type TestElement, withDOM } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { conversationFixture, partial } from './partial-fixtures.js';
import { createIssueChat, type IssueSource } from '../../src/ui/issue-chat.js';
import { createIssuesTab } from '../../src/ui/panel-issues.js';
import type { IssueDetail } from '../../src/core/issues.js';
import type { ExecResult, RunOptions } from '../../src/platform/contract.js';
import { parseGitHubLink } from '../../src/core/github-links.js';
import { createComposer } from '../../src/ui/composer.js';
import { createStore } from '../../src/ui/state.js';

interface TestIssueConv {
  id?: string;
  cwd?: string;
  worktree?: { repo?: string } | null;
}

const row = (number: number, extra: Record<string, unknown> = {}) => ({
  number, title: `Issue ${number}`, state: 'OPEN', url: `https://github.com/o/r/issues/${number}`,
  author: { login: 'octo' }, createdAt: '2026-01-02T03:04:05Z', labels: [], ...extra,
});
const ok = (data: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(data), stderr: '', signal: null, truncated: false });
const click = (button: EventTarget) => button.dispatchEvent(new Event('click'));
const settle = () => Bun.sleep(0);

test('opens only the latest linked issue directly by repo and keeps the original link on failure', () => withDOM(async root => {
  const pending: Array<(result: ExecResult) => void> = [];
  const { tab, view, calls } = setup(root, () => new Promise(resolve => pending.push(resolve)));
  tab.setConversation({ cwd: '/project' });
  const first = parseGitHubLink('https://github.com/a/first/issues/7', 'issues')!;
  const second = parseGitHubLink('https://github.com/b/second/issues/7#issuecomment-1', 'issues')!;
  void tab.openReference(first);
  const latest = tab.openReference(second);
  tab.onShow();
  await settle();
  expect(calls.map(call => call.args.slice(-2))).toEqual([['--repo', 'a/first'], ['--repo', 'b/second']]);
  pending[1]({ ...ok(null), code: 1, stderr: 'offline' });
  await latest;
  pending[0](ok(row(7, { body: 'Previous repo' })));
  await settle();
  expect(requireElement(view, '.panel-toolbar-title').textContent).toBe('b/second #7');
  expect(requireElement(requireElement(requireAll(view, '.issue-view')[1], '.panel-toolbar'), 'a').href).toBe(second.url);
  expect(requireElement(view, '.is-error').textContent).toContain('offline');
  expect(view.textContent).not.toContain('Previous repo');
}));

test('a draft issue can be removed without altering text, then sends one neutral reference', () => withDOM(async root => {
  const store = createStore();
  store.state.platformMode = 'desktop';
  store.state.accessState = 'granted';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  store.getActiveConversation().activeModel = 'sonnet';
  const sent: string[] = [];
  const composer = createComposer(root, { onStop() {}, onSend(text) { sent.push(text); return true; } });
  composer.render(store.state, store.getActiveConversation());
  const textarea = requireElement(root, '.composer-textarea');
  textarea.value = 'Bahas dulu';
  const issue: IssueDetail = {
    number: 7, title: 'Detail', url: 'https://github.com/o/r/issues/7',
    open: true, labels: [], author: '', createdAt: 0, body: 'Hidden body', comments: [],
  };
  expect(composer.addIssue(issue)).toBe(true);
  click(requireElement(root, '.composer-issue-remove'));
  expect(textarea.value).toBe('Bahas dulu');
  expect(sent).toEqual([]);
  composer.addIssue(issue);
  composer.addIssue(issue);
  click(requireElement(root, '.btn-send'));
  await settle();
  expect(sent).toEqual(['Bahas dulu\n\n[o/r#7](https://github.com/o/r/issues/7) — Detail']);
  expect(textarea.value).toBe('');
}));

function setup(
  root: TestElement,
  run: (args: string[], opts: RunOptions) => ExecResult | Promise<ExecResult>,
  onWorkOnIssue?: (item: IssueDetail, conv: TestIssueConv | null) => void,
) {
  const view = document.createElement('div');
  root.append(view);
  const calls: Array<{ args: string[]; cwd?: string }> = [];
  const base = makePartialPlatform();
  const platform = makePartialPlatform({
    kind: 'bridge',
    fs: { ...base.fs, home: async () => '/home/tester' },
    proc: {
      ...base.proc,
      run: async (_cmd: string, args: string[], opts: RunOptions = {}) => { calls.push({ args, cwd: opts.cwd }); return run(args, opts); },
    },
  });
  const tab = createIssuesTab<TestIssueConv>(view, { getPlatform: () => platform, onWorkOnIssue });
  const rows = () => requireAll(view, '.issue-row');
  return { view, tab, calls, rows };
}

test('issues load only once shown, and again for another repo', () => withDOM(async root => {
  const { tab, calls, rows } = setup(root, () => ok([row(1), row(2)]));
  tab.setConversation({ cwd: '/a' });
  expect(calls.length).toBe(0);
  tab.onShow();
  await settle();
  expect(rows().map(item => requireElement(item, '.issue-title').textContent)).toEqual(['Issue 1', 'Issue 2']);
  tab.setConversation({ cwd: '/worktrees/x', worktree: { repo: '/a' } });
  tab.onShow();
  expect(calls.length).toBe(1);
  tab.setConversation({ cwd: '/b' });
  expect(rows().length).toBe(0);
  tab.onShow();
  await settle();
  expect(calls.map(call => call.cwd)).toEqual(['/a', '/b']);
}));

test('a slow answer for the previous repo is dropped', () => withDOM(async root => {
  const pending: Array<(result: ExecResult) => void> = [];
  const { tab, rows } = setup(root, () => new Promise(resolve => pending.push(resolve)));
  tab.setConversation({ cwd: '/a' });
  tab.onShow();
  await settle();
  tab.setConversation({ cwd: '/b' });
  tab.onShow();
  await settle();
  pending[1](ok([row(2)]));
  await settle();
  pending[0](ok([row(1)]));
  await settle();
  expect(rows().map(item => requireElement(item, '.issue-title').textContent)).toEqual(['Issue 2']);
}));

test('the closed filter reloads, and a failure is explained and retried on the next visit', () => withDOM(async root => {
  let reply: ExecResult = ok([]);
  const { view, tab, calls } = setup(root, () => reply);
  tab.setConversation({ cwd: '/a' });
  tab.onShow();
  await settle();
  const status = requireElement(view, '.panel-empty');
  expect(status.textContent).toBe('Tidak ada issue terbuka.');
  reply = { code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login', signal: null, truncated: false };
  click(requireAll(view, '.issue-state-btn')[1]);
  await settle();
  expect(calls[1].args).toContain('closed');
  expect(status.textContent).toContain('gh belum login');
  tab.onShow();
  await settle();
  expect(calls.length).toBe(3);
}));

test('the preview shows the issue, hands it to the new chat, and goes back to the list', () => withDOM(async root => {
  const handed: Array<[number, string | undefined]> = [];
  const issue = row(7, { body: 'Isi issue', comments: [{ author: { login: 'budi' }, createdAt: '', body: 'Setuju' }] });
  const { view, tab, rows } = setup(root, args => ok(args[2] === 'view' ? issue : [row(7)]),
    (item, conv) => { handed.push([item.number, conv?.id]); });
  tab.setConversation({ id: 'chat', cwd: '/a' });
  tab.onShow();
  await settle();
  const [listView, detailView] = requireAll(view, '.issue-view');
  click(rows()[0]);
  await settle();
  expect([listView.hidden, detailView.hidden]).toEqual([true, false]);
  expect(requireElement(view, '.issue-detail-title').textContent).toBe('Issue 7');
  expect(view.querySelectorAll('.issue-comment').length).toBe(1);
  expect(requireElement(view, '.markdown-host').shadowRoot?.textContent).toContain('Isi issue');
  expect(requireElement<HTMLAnchorElement>(view, 'a').href).toBe('https://github.com/o/r/issues/7');
  click(requireElement(view, '.issue-work'));
  await settle();
  expect(handed).toEqual([[7, 'chat']]);
  click(requireElement(detailView, 'button'));
  expect([listView.hidden, detailView.hidden]).toEqual([false, true]);
  expect(document.activeElement).toBe(rows()[0]);
}));

const issue = {
  number: 7, title: 'T', open: true, url: 'https://github.com/o/r/issues/7', author: '', createdAt: 0, labels: [], body: 'B', comments: [],
};

test('the new chat uses the original repo of a worktree chat and only drafts the prompt', async () => {
  const created = conversationFixture({ id: 'new', cwd: '/default' });
  const edits: Array<[string, { keepDraft: boolean }, string]> = [];
  const start = createIssueChat({
    store: { getActiveConversation: () => created, notify() {} },
    createNewChat: async projectId => { created.projectId = projectId; return created; },
    editText: (text, options) => { edits.push([text, options, created.cwd]); return true; },
    toast() {},
  });
  expect(await start(issue, partial<IssueSource>({ cwd: '/worktrees/x', worktree: { repo: '/repo' }, projectId: 'p' }))).toBe(true);
  expect(created).toEqual(conversationFixture({ id: 'new', cwd: '/repo', projectId: 'p' }));
  expect(edits.length).toBe(1);
  expect(edits[0][0]).toContain('#7: T');
  expect(edits[0].slice(1)).toEqual([{ keepDraft: true }, '/repo']);
});

test('nothing is written when another chat was opened meanwhile', async () => {
  const toasts: string[] = [];
  const start = createIssueChat({
    store: { getActiveConversation: () => conversationFixture({ id: 'other' }), notify() {} },
    createNewChat: async () => conversationFixture({ id: 'new', cwd: '/a' }),
    editText: () => { throw new Error('must not write'); },
    toast: message => toasts.push(message),
  });
  expect(await start(issue, partial<IssueSource>({ cwd: '/a' }))).toBe(false);
  expect(toasts.length).toBe(1);
});
