import { expect, test } from 'bun:test';
import { requireElement, requireItem, withDOM } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { partial } from './partial-fixtures.js';
import { createPullRequestIndicator } from '../../src/ui/panel-pull-request.js';
import type { ExecResult, Platform } from '../../src/platform/contract.js';
import type { createPopover } from '../../src/ui/popover.js';

type Popover = ReturnType<typeof createPopover>;
type OpenCustomOpts = Parameters<Popover['openCustom']>[0];

/** Popover stand-in that records what the indicator asked to open. */
function fakePopover() {
  const opened: OpenCustomOpts[] = [];
  const popover = partial<Popover>({
    openCustom(opts: OpenCustomOpts) { opened.push(opts); return true; },
    close() {},
  });
  return { opened, popover };
}

/** Platform whose gh call answers with the given result. */
function platformReplying(result: Partial<ExecResult>): Platform {
  const base = makePartialPlatform();
  return makePartialPlatform({
    fs: { ...base.fs, home: async () => '/home/tester' },
    proc: {
      ...base.proc,
      run: async () => ({ code: 0, stdout: '', stderr: '', signal: null, truncated: false, ...result }),
    },
  });
}

const okJson = JSON.stringify({
  number: 85,
  title: 'fix: side chat',
  url: 'https://github.com/o/r/pull/85',
  state: 'OPEN',
  isDraft: false,
  statusCheckRollup: [{ conclusion: 'FAILURE' }, { conclusion: 'SUCCESS' }],
});

test('indicator shows the PR number and a failing-CI dot for an open PR', () => withDOM(async root => {
  const host = document.createElement('div');
  root.append(host);
  const pr = createPullRequestIndicator({
    popover: fakePopover().popover,
    getPlatform: () => platformReplying({ code: 0, stdout: okJson, stderr: '' }),
  });
  root.append(pr.el);
  await pr.refresh('/repo');

  expect(pr.el.hidden).toBe(false);
  expect(requireElement(pr.el, '.panel-pr-label').textContent).toBe('#85');
  expect(requireElement(pr.el, '.panel-pr-dot').className).toContain('is-failed');
  expect(pr.el.dataset.state).toBe('open');
  expect(pr.el.title).toContain('fix: side chat');
}));

test('indicator without a PR stays icon-only and offers creation only inside a worktree', () => withDOM(async root => {
  const fake = fakePopover();
  let created = 0;
  const pr = createPullRequestIndicator({
    popover: fake.popover,
    getPlatform: () => platformReplying({ code: 1, stdout: '', stderr: 'no pull requests found for branch "x"' }),
    canCreate: () => true,
    onCreate: () => { created += 1; },
  });
  root.append(pr.el);
  await pr.refresh('/repo');

  expect(requireElement(pr.el, '.panel-pr-label').textContent).toBe('');
  pr.el.dispatchEvent(new Event('click'));
  expect(fake.opened).toHaveLength(1);
  const create = requireElement(fake.opened[0].content, '.panel-btn-ghost');
  expect(create.textContent).toBe('Buat PR');
  create.dispatchEvent(new Event('click'));
  expect(created).toBe(1);
}));

test('a PR title with HTML is shown as text in the popover, not as markup', () => withDOM(async root => {
  const fake = fakePopover();
  const json = JSON.stringify({
    number: 7, title: '<img src=x onerror="boom()">', url: 'https://github.com/o/r/pull/7',
    state: 'MERGED', statusCheckRollup: [],
  });
  const pr = createPullRequestIndicator({
    popover: fake.popover,
    getPlatform: () => platformReplying({ code: 0, stdout: json, stderr: '' }),
  });
  root.append(pr.el);
  await pr.refresh('/repo');
  pr.el.dispatchEvent(new Event('click'));

  const title = requireElement(fake.opened[0].content, '.panel-pr-title');
  expect(title.textContent).toBe('#7 <img src=x onerror="boom()">');
  expect(title.querySelector('img')).toBeNull();
  // Merged PRs cannot be queued for merge.
  const merge = requireItem(
    [...fake.opened[0].content.querySelectorAll<HTMLButtonElement>('button')],
    button => button.textContent === 'Merge when ready',
    'Merge when ready button',
  );
  expect(merge.disabled).toBe(true);
}));

test('hide() removes the indicator for folders that are not repositories', () => withDOM(async root => {
  const pr = createPullRequestIndicator({ popover: fakePopover().popover, getPlatform: () => null });
  root.append(pr.el);
  pr.hide();
  expect(pr.el.hidden).toBe(true);
}));
