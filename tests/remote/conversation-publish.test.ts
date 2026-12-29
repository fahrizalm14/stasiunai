import { expect, test } from 'bun:test';
import { buildConversationSnapshot, type RemoteConversationSnapshot } from '../../src/core/remote/conversation-snapshot.js';
import type { Platform } from '../../src/platform/contract.js';
import { bindRemoteConversationPublishing } from '../../src/ui/remote-conversation-publish.js';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { waitFor, withDOM } from '../ui/dom-fixture.js';
import { partial } from '../ui/partial-fixtures.js';

test.each([
  { background: false, visibility: 'visible' },
  { background: true, visibility: 'hidden' },
  { background: true, visibility: 'hiding' },
])('publishes streaming progress before settlement ($background, $visibility)', async ({ background, visibility }) => {
  const hostDocument = { hidden: visibility === 'hidden' };
  let hideOnFrame = false;
  let frameRequests = 0;
  const requestFrame = (callback: () => void) => {
    frameRequests += 1;
    if (hideOnFrame) hostDocument.hidden = true;
    if (!hostDocument.hidden) queueMicrotask(callback);
    return 1;
  };
  await withDOM(async () => {
    const store = createStore();
    store.state.platformMode = 'bridge';
    store.state.storageReady = true;
    store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
    const conv = store.getActiveConversation();
    conv.activeModel = 'sonnet';
    const started = Promise.withResolvers<void>();
    const initialUpdate = Promise.withResolvers<void>();
    const stream = Promise.withResolvers<void>();
    const requestApproval = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const platform = partial<Platform>({ kind: 'bridge' });
    const turns = createChatTurns({
      store,
      getPlatform: () => platform,
      idleTimeoutMs: 0,
      async *startTurn() {
        started.resolve();
        await stream.promise;
        yield { type: 'text', delta: 'Saya cek dulu.' };
        yield { type: 'step', kind: 'command', title: 'Periksa folder', detail: '', key: 'ls', state: 'running' };
        await requestApproval.promise;
        yield { type: 'approval', id: 'a', tool: 'Bash', detail: 'ls', write: true };
        yield { type: 'step', kind: 'command', title: 'Periksa folder', detail: '', key: 'ls', state: 'done' };
        await finish.promise;
        yield { type: 'done', status: 'success' };
      },
    });
    const stopWaitingForInitialUpdate = store.subscribe(update => {
      if (update?.conversation === conv) initialUpdate.resolve();
    });
    expect(turns.send('Periksa folder')).toBe(true);
    await started.promise;
    await initialUpdate.promise;
    stopWaitingForInitialUpdate();
    if (background) store.addConversation();

    const sent: RemoteConversationSnapshot[] = [];
    const workspaceApprovals: boolean[] = [];
    let checkpoints = 0;
    const stopPublishing = bindRemoteConversationPublishing(store, {
      getRemoteState: () => ({ enabled: true, used: true }),
      isLocalHostActive: () => true,
      getWatchedIds: () => undefined,
      refreshProjectGit: () => {},
      syncLocalWorkspace: () => workspaceApprovals.push(Boolean(conv.messages.at(-1)?.approvals?.length)),
      publishConversation: chat => {
        if (chat === conv) sent.push(buildConversationSnapshot(chat));
      },
      syncCheckpoints: () => { checkpoints += 1; },
    });

    try {
      hideOnFrame = visibility === 'hiding';
      stream.resolve();
      await waitFor(() => checkpoints, 1);
      expect(sent.at(-1)?.running).toBe(true);
      const message = sent.at(-1)?.messages.at(-1);
      expect(message).toMatchObject({ text: 'Saya cek dulu.', steps: [{ title: 'Periksa folder', state: 'running' }] });
      expect(workspaceApprovals).toEqual([]);

      requestApproval.resolve();
      await waitFor(() => checkpoints, 2);
      expect(sent.at(-1)?.running).toBe(true);
      expect(sent.at(-1)?.messages.at(-1)).toMatchObject({
        approvals: [{ id: 'a', tool: 'Bash' }],
        steps: [{ id: message?.steps?.[0]?.id, state: 'done' }],
      });
      expect(workspaceApprovals).toEqual([true]);
      if (visibility === 'hidden') expect(frameRequests).toBe(0);
      if (visibility === 'hiding') expect(hostDocument.hidden).toBe(true);
    } finally {
      requestApproval.resolve();
      finish.resolve();
      try {
        await waitFor(() => sent.at(-1)?.running, false);
      } finally {
        stopPublishing();
      }
    }
  }, { document: hostDocument, requestAnimationFrame: requestFrame, cancelAnimationFrame: () => {} });
}, 12_000);

test('a quota refresh reaches phones as one workspace update', () => withDOM(async () => {
  const store = createStore();
  store.state.storageReady = true;
  let enabled = false;
  let workspaces = 0;
  let conversations = 0;
  const stop = bindRemoteConversationPublishing(store, {
    getRemoteState: () => ({ enabled, used: false }),
    isLocalHostActive: () => true,
    getWatchedIds: () => undefined,
    refreshProjectGit: () => {},
    syncLocalWorkspace: () => { workspaces += 1; },
    publishConversation: () => { conversations += 1; },
    syncCheckpoints: () => {},
  });
  store.notify({ scope: 'quota' });
  await Bun.sleep(450);
  expect(workspaces).toBe(0);
  enabled = true;
  for (let i = 0; i < 3; i++) store.notify({ scope: 'quota' });
  await waitFor(() => workspaces, 1);
  await Bun.sleep(250);
  expect([workspaces, conversations]).toEqual([1, 0]);
  store.notify({ scope: 'quota' });
  stop();
  await Bun.sleep(450);
  expect(workspaces).toBe(1);
}));
