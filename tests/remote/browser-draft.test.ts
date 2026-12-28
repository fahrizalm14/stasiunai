import { describe, expect, test } from 'bun:test';
import type { HostWorkspaceSnapshot } from '../../src/core/remote/host-manager.js';
import { isImmutableAsset } from '../../src/pwa/asset-rules.js';
import { createRemoteBrowserModel } from '../../src/ui/remote-browser-model.js';

function workspace(conversations: HostWorkspaceSnapshot['conversations'] = []): HostWorkspaceSnapshot {
  return {
    projects: [{ id: 'p1', name: 'Toko', path: '/toko', defaultAgent: 'codex', defaultModel: 'gpt-b', defaultEffort: 'max' }],
    conversations,
    settings: { defaultAgent: 'claude', defaultCwd: '/rumah', defaultModel: 'opus', defaultEffort: 'high' },
    models: {
      claude: { models: [{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'high'] }, { id: 'opus', label: 'Opus', efforts: ['high'] }], defaultModel: 'sonnet' },
      codex: { models: [{ id: 'gpt-a', label: 'A', efforts: ['low'] }, { id: 'gpt-b', label: 'B', efforts: ['low', 'high'] }], defaultModel: 'gpt-a' },
    },
  } as unknown as HostWorkspaceSnapshot;
}

describe('New chat draft on the phone', () => {
  test('follows the Mac defaults, then those of the chosen project', () => {
    const model = createRemoteBrowserModel();
    model.applyWorkspace(workspace());
    const draft = model.startDraft();
    expect(draft).toMatchObject({ projectId: null, cwd: '/rumah', activeAgent: 'claude', activeModel: 'opus', activeEffort: 'high' });
    model.setDraftProject('p1');
    expect(draft).toMatchObject({ projectId: 'p1', cwd: '/toko', activeAgent: 'codex', activeModel: 'gpt-b' });
    expect(['low', 'high']).toContain(draft.activeEffort);
    model.setDraftProject('not-registered');
    expect(draft.projectId).toBeNull();
  });

  test('keeps the draft and a chosen model across workspace updates', () => {
    const model = createRemoteBrowserModel();
    model.applyWorkspace(workspace());
    const draft = model.startDraft();
    model.setModel(draft.id, 'codex', 'gpt-a', 'low');
    model.applyWorkspace(workspace());
    expect(model.active()).toBe(draft);
    expect(model.startDraft()).toBe(draft);
    expect(draft).toMatchObject({ activeAgent: 'codex', activeModel: 'gpt-a', activeEffort: 'low' });
    expect(model.state.visibleConversationIds).toEqual([]);
  });

  test('a sent draft is locked and becomes a normal chat once the Mac lists it', () => {
    const model = createRemoteBrowserModel();
    model.applyWorkspace(workspace());
    const { id } = model.startDraft();
    model.setDraftSent(true);
    model.setDraftProject('p1');
    expect(model.active()?.projectId).toBeNull();
    model.applyWorkspace(workspace([{ id, title: 'Halo', projectId: null, updatedAt: 1 }] as unknown as HostWorkspaceSnapshot['conversations']));
    expect(model.isDraft(id)).toBe(false);
    expect(model.isDraftSent()).toBe(false);
    expect(model.active()).toMatchObject({ id, loaded: false });
    expect(model.state.conversations).toHaveLength(1);
    expect(model.startDraft().id).not.toBe(id);
  });
});

describe('Phone asset cache', () => {
  test('keeps only content-addressed files of this Mac', () => {
    const origin = 'https://mac.ts.net';
    const allowed = (path: string) => isImmutableAsset(new URL(path, origin), origin);
    expect(allowed('/chunk-a1b2c3d4.js')).toBe(true);
    expect(allowed('/')).toBe(false);
    expect(allowed('/remote/conversation?id=1')).toBe(false);
    expect(allowed('/remote/chunk-a1b2c3d4.js')).toBe(false);
    expect(allowed('https://other.example/chunk-a1b2c3d4.js')).toBe(false);
  });
});
