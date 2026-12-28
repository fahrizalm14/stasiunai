import { expect, test } from 'bun:test';
import { buildConversationSnapshot, type RemoteConversationSnapshot } from '../../src/core/remote/conversation-snapshot.js';
import type { HostWorkspaceSnapshot } from '../../src/core/remote/host-manager.js';
import { createRemoteBrowserModel } from '../../src/ui/remote-browser-model.js';
import { createRemoteComposer, type RemoteComposerHandlers } from '../../src/ui/remote-browser-composer.js';
import { createRemoteProjectGit } from '../../src/ui/remote-project-git.js';
import { runQueueAction, snapshotQueue, type RemoteQueueHost } from '../../src/ui/remote-queue.js';
import { createConversation } from '../../src/ui/state.js';
import type { TaskItem } from '../../src/ui/task-queue.js';
import { requireElement, requireMatch, withDOM } from '../ui/dom-fixture.js';
import { partial } from '../ui/partial-fixtures.js';

const item = (id: string, conversationId: string, kind: TaskItem['kind'] = 'message') => partial<TaskItem>({
  id, conversationId, kind, titleText: `pesan ${id}`, prompt: `rahasia ${id}`, context: partial<TaskItem['context']>({ agent: 'codex' }),
});

function host(items: TaskItem[]) {
  const calls: string[] = [];
  const queue: RemoteQueueHost = {
    queued: id => items.filter(entry => entry.conversationId === id),
    isPaused: () => true,
    holdReason: () => 'paused',
    canAdd: () => false,
    cancel: async id => { calls.push(`cancel:${id}`); return true; },
    sendNow: async id => { calls.push(`send:${id}`); return true; },
    resume: id => { calls.push(`resume:${id}`); },
    retryQuota: id => { calls.push(`quota:${id}`); },
  };
  return { queue, calls };
}

function workspace(git = true): HostWorkspaceSnapshot {
  return {
    projects: [{ id: 'p1', name: 'Toko', path: '/toko', ...(git ? { git: { label: 'abc1234 awal' } } : {}) }, { id: 'p2', name: 'Catatan', path: '/catatan' }],
    conversations: [{ id: 'c1', title: 'Chat', projectId: 'p1' }],
    settings: { defaultAgent: 'claude', defaultCwd: '/rumah' }, models: {},
  } as unknown as HostWorkspaceSnapshot;
}

test('the snapshot carries the waiting messages and nothing for an empty queue', () => {
  const conv = createConversation({ id: 'c1', loaded: true });
  const { queue } = host([item('t1', 'c1'), item('t2', 'other')]);
  const snapshot = buildConversationSnapshot(conv, 20, snapshotQueue(conv, queue));
  expect(snapshot.queue).toEqual({ items: [{ id: 't1', text: 'pesan t1', kind: 'message', agent: 'codex' }], paused: true, reason: 'paused' });
  expect(JSON.stringify(snapshot)).not.toContain('rahasia');
  expect(buildConversationSnapshot(conv, 20, snapshotQueue(conv, host([]).queue))).not.toHaveProperty('queue');
});

test('a phone cannot change queued messages of another chat', async () => {
  const conv = createConversation({ id: 'c1' });
  const { queue, calls } = host([item('t1', 'c1'), item('t2', 'other'), item('bg', 'c1', 'background')]);
  expect((await runQueueAction(conv, queue, 'cancel', 't2')).ok).toBe(false);
  expect((await runQueueAction(conv, queue, 'send_now', 'bg')).ok).toBe(false);
  expect((await runQueueAction(conv, queue, 'send_now', 't1')).ok).toBe(true);
  expect((await runQueueAction(conv, queue, 'resume', '')).ok).toBe(true);
  expect(calls).toEqual(['send:t1', 'resume:c1']);
});

test('Git projects are looked up once until the answer is outdated', async () => {
  let time = 0;
  let changes = 0;
  const seen: string[] = [];
  const git = createRemoteProjectGit({
    async inspect(path) {
      seen.push(path);
      if (path === '/rusak') throw new Error('gagal');
      return path === '/toko' ? { label: 'abc awal' } : null;
    },
    onChange: () => { changes += 1; }, now: () => time,
  });
  await git.refresh(['/toko', '/rusak']);
  await git.refresh(['/toko', '/rusak']);
  expect([git.label('/toko'), git.label('/rusak'), changes]).toEqual(['abc awal', null, 1]);
  expect(seen).toHaveLength(2);
  time = 5 * 60_000;
  await git.refresh(['/toko']);
  expect(seen).toHaveLength(3);
  expect(changes).toBe(1);
  expect(await git.check('/toko')).toBe(true);
  expect(await git.check('/rusak')).toBe(false);
});

test('the draft worktree choice needs a Git project and is reset with the project', () => {
  const model = createRemoteBrowserModel();
  model.applyWorkspace(workspace());
  const draft = model.startDraft();
  model.setDraftWorktree(true);
  expect(draft.workdirMode).not.toBe('worktree');
  model.setDraftProject('p1');
  model.setDraftWorktree(true);
  model.applyWorkspace(workspace());
  expect(draft.workdirMode).toBe('worktree');
  model.setDraftProject('p2');
  expect(draft.workdirMode).toBe('project');
  model.setDraftProject('p1');
  model.setDraftWorktree(true);
  model.applyWorkspace(workspace(false));
  expect(draft.workdirMode).toBe('project');
});

test('the phone composer shows the queue and the worktree pill', () => withDOM(async root => {
  const model = createRemoteBrowserModel();
  model.applyWorkspace(workspace());
  const actions: string[] = [];
  const composer = createRemoteComposer(root, partial<RemoteComposerHandlers>({
    onQueueAction: (id, action, itemId) => { actions.push(`${id}:${action}:${itemId ?? ''}`); },
  }));
  const show = (isDraft: boolean) => {
    const conv = model.active()!;
    composer.render({
      state: model.state, conv, online: true, isDraft, isStarting: false,
      queue: model.queue(conv.id), worktree: model.worktree(conv.id), commit: model.projectCommit(conv.projectId),
      hasPermissions: model.hasPermissions(), quota: model.quota(),
    });
  };
  const pill = () => requireElement<HTMLButtonElement>(composer.el, '.pill-worktree');
  const click = (label: string) => requireMatch(composer.el, 'button', node =>
    node.getAttribute('aria-label') === label || node.textContent === label).dispatchEvent(new Event('click'));

  model.select('c1');
  const stored = createConversation({ id: 'c1', projectId: 'p1', loaded: true });
  stored.worktree = { path: '/wt', base: 'abcdef123456', repo: '/toko' };
  const send = (conv: typeof stored, items: TaskItem[]) => model.applySnapshot(
    JSON.parse(JSON.stringify(buildConversationSnapshot(conv, 20, snapshotQueue(conv, host(items).queue)))) as RemoteConversationSnapshot);
  send(stored, [item('t1', 'c1')]);
  show(false);
  expect(requireElement(composer.el, '.composer-queue-text').textContent).toBe('pesan t1');
  click('Kirim sekarang');
  click('Batalkan pesan ini');
  click('Lanjutkan');
  expect(actions).toEqual(['c1:send_now:t1', 'c1:cancel:t1', 'c1:resume:']);
  expect(pill().textContent).toBe('Worktree · abcdef1');
  expect(pill().disabled).toBe(true);
  send(stored, []);
  show(false);
  expect(requireElement<HTMLElement>(composer.el, '.composer-queue').hidden).toBe(true);

  model.startDraft();
  show(true);
  expect(pill().hidden).toBe(true);
  model.setDraftProject('p1');
  show(true);
  expect([pill().hidden, pill().disabled, pill().textContent]).toEqual([false, false, 'Folder proyek']);
  model.setDraftWorktree(true);
  show(true);
  expect(pill().textContent).toBe('Worktree baru');
}));
