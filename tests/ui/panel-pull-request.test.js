import { expect, test } from 'bun:test';
import { withDOM } from './dom-fixture.js';
import { createPullRequestIndicator } from '../../src/ui/panel-pull-request.js';

/** Popover stand-in that records what the indicator asked to open. */
function fakePopover() {
  const opened = [];
  return {
    opened,
    openCustom(opts) { opened.push(opts); return true; },
    close() {},
  };
}

/** Platform whose gh call answers with the given result. */
function platformReplying(result) {
  return {
    fs: { home: async () => '/home/tester' },
    proc: { run: async () => result },
  };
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
    popover: fakePopover(),
    getPlatform: () => platformReplying({ code: 0, stdout: okJson, stderr: '' }),
  });
  root.append(pr.el);
  await pr.refresh('/repo');

  expect(pr.el.hidden).toBe(false);
  expect(pr.el.querySelector('.panel-pr-label').textContent).toBe('#85');
  expect(pr.el.querySelector('.panel-pr-dot').className).toContain('is-failed');
  expect(pr.el.dataset.state).toBe('open');
  expect(pr.el.title).toContain('fix: side chat');
}));

test('indicator without a PR stays icon-only and offers creation only inside a worktree', () => withDOM(async root => {
  const popover = fakePopover();
  let created = 0;
  const pr = createPullRequestIndicator({
    popover,
    getPlatform: () => platformReplying({ code: 1, stdout: '', stderr: 'no pull requests found for branch "x"' }),
    canCreate: () => true,
    onCreate: () => { created += 1; },
  });
  root.append(pr.el);
  await pr.refresh('/repo');

  expect(pr.el.querySelector('.panel-pr-label').textContent).toBe('');
  pr.el.dispatchEvent(new Event('click'));
  expect(popover.opened).toHaveLength(1);
  const create = popover.opened[0].content.querySelector('.panel-btn-ghost');
  expect(create.textContent).toBe('Buat PR');
  create.dispatchEvent(new Event('click'));
  expect(created).toBe(1);
}));

test('a PR title with HTML is shown as text in the popover, not as markup', () => withDOM(async root => {
  const popover = fakePopover();
  const json = JSON.stringify({
    number: 7, title: '<img src=x onerror="boom()">', url: 'https://github.com/o/r/pull/7',
    state: 'MERGED', statusCheckRollup: [],
  });
  const pr = createPullRequestIndicator({
    popover,
    getPlatform: () => platformReplying({ code: 0, stdout: json, stderr: '' }),
  });
  root.append(pr.el);
  await pr.refresh('/repo');
  pr.el.dispatchEvent(new Event('click'));

  const title = popover.opened[0].content.querySelector('.panel-pr-title');
  expect(title.textContent).toBe('#7 <img src=x onerror="boom()">');
  expect(title.querySelector('img')).toBeNull();
  // Merged PRs cannot be queued for merge.
  const merge = [...popover.opened[0].content.querySelectorAll('button')]
    .find(button => button.textContent === 'Merge when ready');
  expect(merge.disabled).toBe(true);
}));

test('hide() removes the indicator for folders that are not repositories', () => withDOM(async root => {
  const pr = createPullRequestIndicator({ popover: fakePopover(), getPlatform: () => null });
  root.append(pr.el);
  pr.hide();
  expect(pr.el.hidden).toBe(true);
}));
