import { describe, expect, test } from 'bun:test';
import { buildConversationSnapshot } from '../../src/core/remote/conversation-snapshot.js';
import type { HostWorkspaceSnapshot } from '../../src/core/remote/host-manager.js';
import { createRemoteBrowserModel } from '../../src/ui/remote-browser-model.js';
import { createHistoryLoader, type HistoryFetchResult } from '../../src/ui/remote-browser-history.js';
import { createConversation, type AgentStep, type ChatMessage } from '../../src/ui/state.js';

const workspace: HostWorkspaceSnapshot = {
  projects: [{ id: 'p', name: 'Proyek', path: '/tmp/p' }],
  conversations: [{ id: 'a', title: 'Chat A', projectId: 'p' }, { id: 'b', title: 'Chat B', projectId: 'hilang' }],
  cliStatus: {},
  settings: { defaultAgent: 'claude', defaultCwd: '/tmp/p', hostName: 'Mac' },
};

function step(id: string, state: AgentStep['state']): AgentStep {
  return { id, kind: 'command', title: id, detail: 'ls', state, info: { op: 'command', command: 'ls' } };
}

function snapshot(steps: AgentStep[], text = 'Jawaban akhir', loaded = true) {
  const message: ChatMessage = { id: 'm1', role: 'assistant', createdAt: 1, text, agent: 'codex', steps, approvals: [] };
  return buildConversationSnapshot(createConversation({
    id: 'a', title: 'Chat A', cwd: '/tmp/p', activeAgent: 'codex', loaded, messages: loaded ? [message] : [],
  }));
}

describe('Phone view model', () => {
  test('maps the host workspace and puts chats of unknown projects outside projects', () => {
    const model = createRemoteBrowserModel();
    model.applyWorkspace(workspace);
    expect(model.active()?.id).toBe('a');
    expect(model.state.conversations.map(conv => conv.projectId)).toEqual(['p', null]);
    expect(model.select('hilang')).toBe(false);
  });

  test('updates keep message and step identity, order, and the final answer', () => {
    const model = createRemoteBrowserModel();
    model.applyWorkspace(workspace);
    model.applySnapshot(snapshot([step('s1', 'done'), step('s2', 'running')], 'Sebagian'));
    const message = model.active()!.messages[0]!;
    const first = message.steps![0];
    model.applySnapshot(snapshot([step('s1', 'done'), step('s2', 'done'), step('s3', 'running')]));
    const updated = model.active()!.messages[0]!;
    expect(updated).toBe(message);
    expect(updated.steps![0]).toBe(first!);
    expect(updated.steps!.map(s => `${s.id}:${s.state}`)).toEqual(['s1:done', 's2:done', 's3:running']);
    expect(updated.steps![0]!.info?.command).toBe('ls');
    expect(updated.text).toBe('Jawaban akhir');
  });

  test('a host that has not read the history does not blank a chat already shown', () => {
    const model = createRemoteBrowserModel();
    model.applyWorkspace(workspace);
    expect(model.active()!.loaded).toBe(false);
    model.applySnapshot(snapshot([]));
    model.applySnapshot(snapshot([], '', false));
    model.applyWorkspace(workspace);
    expect(model.active()!.loaded).toBe(true);
    expect(model.active()!.messages).toHaveLength(1);
  });
});

describe('Phone history loader', () => {
  function run(fetch: () => Promise<HistoryFetchResult>, timeoutMs = 500) {
    const opened: string[] = [];
    const failed: string[] = [];
    let applied = 0;
    const loader = createHistoryLoader({
      fetch, timeoutMs, pollMs: 2,
      requestOpen: async id => { opened.push(id); return true; },
      isActive: () => true,
      apply: snap => { if (snap.loaded) applied += 1; return snap.loaded; },
      fail: id => { failed.push(id); },
    });
    return { loader, opened, failed, applied: () => applied };
  }

  test('asks the Mac to open an unpublished chat, then polls until it arrives', async () => {
    let calls = 0;
    const h = run(async () => (++calls < 3 ? { missing: true } : { snapshot: snapshot([]) }));
    h.loader.open('a');
    await Bun.sleep(60);
    expect(h.opened).toEqual(['a']);
    expect(h.applied()).toBe(1);
    expect(calls).toBe(3);
    expect(h.failed).toEqual([]);
  });

  test('reports a failure instead of staying empty when the Mac never answers', async () => {
    const h = run(async () => ({ missing: true }), 15);
    h.loader.open('a');
    await Bun.sleep(80);
    expect(h.failed).toEqual(['a']);
  });

  test('stops polling when the user leaves the chat', async () => {
    let calls = 0;
    const h = run(async () => { calls += 1; return { missing: true }; });
    h.loader.open('a');
    h.loader.stop();
    await Bun.sleep(20);
    expect(calls).toBe(1);
    expect(h.failed).toEqual([]);
  });
});
