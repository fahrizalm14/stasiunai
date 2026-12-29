import { expect, test } from 'bun:test';
import { buildConversationSnapshot, type RemoteConversationSnapshot } from '../../src/core/remote/conversation-snapshot.js';
import type { HostWorkspaceSnapshot } from '../../src/core/remote/host-manager.js';
import type { QuotaSnapshot } from '../../src/core/quota.js';
import { createRemoteBrowserModel } from '../../src/ui/remote-browser-model.js';
import { createRemoteComposer, type RemoteComposerHandlers } from '../../src/ui/remote-browser-composer.js';
import { createConversation } from '../../src/ui/state.js';
import { requireElement, requireMatch, withDOM } from '../ui/dom-fixture.js';
import { partial } from '../ui/partial-fixtures.js';

const each = <T>(value: T) => ({ claude: value, codex: value, agy: value });
const QUOTA: QuotaSnapshot = { data: each(null), loading: each(false), exhausted: { ...each(false), claude: true }, now: 5 };

/** Without options this is what a Mac with an older app sends. */
function workspace(options: { permission?: string; quota?: QuotaSnapshot } = {}): HostWorkspaceSnapshot {
  return {
    projects: [{ id: 'p1', name: 'Toko', path: '/toko', permission: 'read-only' }],
    conversations: [{ id: 'c1', title: 'Chat', projectId: 'p1' }],
    settings: { defaultAgent: 'claude', defaultCwd: '/rumah', ...(options.permission ? { defaultPermission: options.permission } : {}) },
    models: { claude: { models: [{ id: 'sonnet', label: 'Sonnet', efforts: ['high'] }], defaultModel: 'sonnet' } },
    quota: options.quota,
  } as unknown as HostWorkspaceSnapshot;
}

test('a draft follows the project permission until the phone picks one', () => {
  const model = createRemoteBrowserModel();
  model.applyWorkspace(workspace({ permission: 'ask' }));
  const draft = model.startDraft();
  expect(draft.activePermission).toBe('ask');
  model.setDraftProject('p1');
  expect(draft.activePermission).toBe('read-only');
  model.setPermission(draft.id, 'edit');
  model.applyWorkspace(workspace({ permission: 'ask' }));
  expect(draft).toMatchObject({ activePermission: 'edit', permissionOverride: true });
  model.setPermission(draft.id, null);
  expect(draft).toMatchObject({ activePermission: 'read-only', permissionOverride: false });
});

test('the snapshot carries the permission of the Mac, and an older Mac changes nothing', () => {
  const model = createRemoteBrowserModel();
  model.applyWorkspace(workspace({ permission: 'edit' }));
  model.select('c1');
  const stored = createConversation({ id: 'c1', loaded: true });
  stored.activePermission = 'ask';
  stored.permissionOverride = true;
  const snapshot = JSON.parse(JSON.stringify(buildConversationSnapshot(stored))) as RemoteConversationSnapshot;
  model.applySnapshot(snapshot);
  expect(model.active()).toMatchObject({ activePermission: 'ask', permissionOverride: true });
  delete snapshot.permission;
  delete snapshot.permissionOverride;
  model.applySnapshot(snapshot);
  expect(model.active()).toMatchObject({ activePermission: 'ask', permissionOverride: true });
});

test('the phone composer offers permissions and quota only when the Mac shares them', () => withDOM(async root => {
  const model = createRemoteBrowserModel();
  const picked: string[] = [];
  let refreshes = 0;
  const composer = createRemoteComposer(root, partial<RemoteComposerHandlers>({
    onSelectPermission: (id, permission) => { picked.push(`${id}:${permission}`); },
    onRefreshQuota: () => { refreshes += 1; },
  }));
  const show = (online = true) => {
    const conv = model.active()!;
    composer.render({
      state: model.state, conv, online, isDraft: true, isStarting: false, queue: undefined, worktree: undefined, commit: null,
      hasPermissions: model.hasPermissions(), quota: model.quota(),
    });
    return conv;
  };
  const pill = () => requireElement<HTMLButtonElement>(composer.el, '.pill-permission');
  const badge = () => requireElement<HTMLElement>(composer.el, '.pill-quota-badge');
  const choose = (text: string) => {
    pill().dispatchEvent(new Event('click'));
    requireMatch(root, 'button', node => (node.textContent ?? '').startsWith(text)).dispatchEvent(new Event('click'));
  };

  model.applyWorkspace(workspace());
  model.startDraft();
  show();
  expect([pill().hidden, badge().hidden]).toEqual([true, true]);

  model.applyWorkspace(workspace({ permission: 'edit', quota: QUOTA }));
  expect(model.quota()?.now).toBeUndefined();
  const conv = show();
  expect([pill().hidden, pill().disabled, badge().hidden]).toEqual([false, false, false]);
  choose('Plan');
  choose('Dari pengaturan');
  expect(picked).toEqual([`${conv.id}:read-only`, `${conv.id}:null`]);

  composer.openQuota(pill());
  requireMatch(root, 'button', node => /perbarui|segarkan|muat ulang/i.test(`${node.getAttribute('aria-label')} ${node.textContent}`))
    .dispatchEvent(new Event('click'));
  expect(refreshes).toBe(1);

  show(false);
  expect(pill().disabled).toBe(true);
}));
