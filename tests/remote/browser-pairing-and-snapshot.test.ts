import { describe, expect, test } from 'bun:test';
import {
  consumePairingHashFromLocation,
  parsePairingInput,
} from '../../src/core/remote/client.js';
import {
  buildConversationSnapshot,
  getFinalAssistantText,
} from '../../src/core/remote/conversation-snapshot.js';
import {
  createRemoteBrowserStorage,
  deviceStorageKey,
  sessionStorageKey,
  type StorageLike,
} from '../../src/ui/remote-browser-storage.js';
import type { AgentStep, Conversation } from '../../src/ui/state.js';
import { withDOM } from '../ui/dom-fixture.js';

function createMemoryStorageLike(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

function makeConversation(partial: Partial<Conversation> & Pick<Conversation, 'id' | 'activeAgent' | 'messages'>): Conversation {
  return {
    projectId: 'proj-1',
    title: 'Uji Remote',
    pinned: false,
    archived: false,
    remote: false,
    persisted: true,
    loaded: true,
    createdAt: 1000,
    updatedAt: 2000,
    cwd: '/Users/tester/project',
    activeModel: 'default',
    activeEffort: 'medium',
    activePermission: 'ask',
    permissionOverride: false,
    lastMessageAgent: partial.activeAgent,
    sessions: {},
    running: false,
    ...partial,
  };
}

describe('parsePairingInput and consumePairingHashFromLocation', () => {
  test('parses #pair= URL for HTTPS and loopback HTTP origins', () => {
    const https = parsePairingInput('https://mac-rumah.tailnet.ts.net/#pair=ch_abc123.tok_0123456789abcdef');
    expect(https).toEqual({
      challengeId: 'ch_abc123',
      token: 'tok_0123456789abcdef',
      hostUrl: 'https://mac-rumah.tailnet.ts.net',
    });

    const loopback = parsePairingInput('http://127.0.0.1:47821/#pair=ch_local01.tok_fedcba9876543210');
    expect(loopback).toEqual({
      challengeId: 'ch_local01',
      token: 'tok_fedcba9876543210',
      hostUrl: 'http://127.0.0.1:47821',
    });
  });

  test('parses bare #pair= fragment with fallbackOrigin and legacy JSON QR payload', () => {
    const fragment = parsePairingInput('#pair=ch_frag01.tok_1122334455667788', 'https://mac.tailnet.ts.net');
    expect(fragment.challengeId).toBe('ch_frag01');
    expect(fragment.token).toBe('tok_1122334455667788');
    expect(fragment.hostUrl).toBe('https://mac.tailnet.ts.net');

    const json = parsePairingInput(JSON.stringify({
      v: 1,
      hostId: 'host-1',
      hostName: 'Mac Studio',
      url: 'https://mac.tailnet.ts.net',
      challengeId: 'ch-json-1',
      token: 'tok-json-1234567890',
      expiresAt: Date.now() + 60_000,
    }));
    expect(json.challengeId).toBe('ch-json-1');
    expect(json.hostId).toBe('host-1');
    expect(json.hostName).toBe('Mac Studio');
    expect(json.hostUrl).toBe('https://mac.tailnet.ts.net');
  });

  test('rejects invalid pairing inputs, missing origin, and non-HTTPS remote URLs', () => {
    expect(() => parsePairingInput('')).toThrow();
    expect(() => parsePairingInput('#pair=ch_frag01.tok_1122334455667788')).toThrow();
    expect(() => parsePairingInput('https://mac.tailnet.ts.net/#pair=bad')).toThrow();
    expect(() => parsePairingInput('https://mac.tailnet.ts.net/#pair=ab.short')).toThrow();
    expect(() => parsePairingInput('http://mac.example.com:47821/#pair=ch_abc123.tok_0123456789abcdef')).toThrow();
    expect(() => parsePairingInput('not a url')).toThrow();
  });

  test('consumePairingHashFromLocation parses and strips hash via history.replaceState', () => {
    withDOM(() => {
      const calls: string[] = [];
      const win = window as unknown as { history?: { replaceState: (data: unknown, unused: string, url?: string | URL | null) => void } };
      const originalHistory = win.history;
      win.history = {
        replaceState: (_data, _unused, url) => {
          calls.push(String(url ?? ''));
        },
      };
      try {
        const parsed = consumePairingHashFromLocation({
          hash: '#pair=ch_hash01.tok_abcdef0123456789',
          origin: 'https://mac.tailnet.ts.net',
          pathname: '/',
          search: '?view=remote',
        });
        expect(parsed).toEqual({
          challengeId: 'ch_hash01',
          token: 'tok_abcdef0123456789',
          hostUrl: 'https://mac.tailnet.ts.net',
        });
        expect(calls).toEqual(['/?view=remote']);

        const none = consumePairingHashFromLocation({
          hash: '',
          origin: 'https://mac.tailnet.ts.net',
          pathname: '/',
          search: '',
        });
        expect(none).toBeNull();
        expect(calls).toHaveLength(1);
      } finally {
        win.history = originalHistory;
      }
    });
  });
});

describe('buildConversationSnapshot across Claude Code, Codex, and Antigravity', () => {
  const adapterFixtures: Array<{ agent: 'claude' | 'codex' | 'agy'; prefix: string; steps: AgentStep[] }> = [
    {
      agent: 'claude',
      prefix: 'Memeriksa file dulu.\n\n',
      steps: [
        { id: 'cl-1', key: 'toolu_1', kind: 'tool', title: 'Read src/app.ts', detail: 'lines 1-40', state: 'done', textOffset: 0 },
        {
          id: 'cl-2',
          key: 'toolu_2',
          kind: 'plan',
          title: 'Checklist',
          detail: '',
          state: 'running',
          info: {
            op: 'todo',
            todos: [
              { text: 'Perbaiki backend', status: 'completed' },
              { text: 'Uji UI HP', status: 'in_progress' },
            ],
          },
        },
        { id: 'cl-3', key: 'toolu_3', kind: 'command', title: 'bun run typecheck', detail: 'exit 0', state: 'done' },
      ],
    },
    {
      agent: 'codex',
      prefix: 'Menjalankan pengecekan.\n\n',
      steps: [
        { id: 'cx-1', key: 'call_1', kind: 'command', title: 'cargo test', detail: '23 passed', state: 'done', textOffset: 0 },
        {
          id: 'cx-2',
          key: 'call_2',
          kind: 'plan',
          title: 'Plan',
          detail: '',
          state: 'done',
          info: {
            kind: 'todos',
            items: [
              { id: 'cx-t1', content: 'Audit auth', status: 'completed' },
              { id: 'cx-t2', content: 'Cek reconnect', status: 'pending' },
            ],
          } as unknown as AgentStep['info'],
        },
        { id: 'cx-3', key: 'call_3', kind: 'file', title: 'Edit remote_server.rs', detail: '+12 -4', state: 'done' },
      ],
    },
    {
      agent: 'agy',
      prefix: 'Menganalisis snapshot.\n\n',
      steps: [
        { id: 'ag-1', key: 'agy_step_1', kind: 'thinking', title: 'Merancang alur pairing', detail: 'Gunakan fragment #pair=', state: 'done' },
        {
          id: 'ag-2',
          key: 'agy_step_2',
          kind: 'plan',
          title: 'Langkah',
          detail: '',
          state: 'running',
          info: {
            kind: 'todos',
            todos: [
              { id: 'ag-t1', title: 'Buat storage helper', status: 'x' },
              { id: 'ag-t2', title: 'Jalankan tes', status: '~' },
            ],
          } as unknown as AgentStep['info'],
        },
        { id: 'ag-3', key: 'agy_step_3', kind: 'tool', title: 'Write test', detail: 'ok', state: 'done' },
      ],
    },
  ];

  for (const fixture of adapterFixtures) {
    test(`preserves step identity, order, checklist, approvals, and final answer for ${fixture.agent}`, () => {
      const answer = `Jawaban akhir dari ${fixture.agent}.`;
      const fullText = `${fixture.prefix}${answer}`;
      const conv = makeConversation({
        id: `conv-${fixture.agent}`,
        activeAgent: fixture.agent,
        running: true,
        messages: [
          { id: 'm-user', role: 'user', createdAt: 1000, text: 'Cek status.' },
          {
            id: 'm-asst',
            role: 'assistant',
            createdAt: 1001,
            agent: fixture.agent,
            status: 'streaming',
            text: fullText,
            answerOffset: fixture.prefix.length,
            steps: fixture.steps,
            approvals: [{ id: 'appr-1', tool: 'bash', detail: 'ls -la', write: false }],
          },
        ],
      });

      const streamingSnap = buildConversationSnapshot(conv);
      expect(streamingSnap.messages).toHaveLength(2);
      const asst = streamingSnap.messages[1]!;
      expect(asst.steps?.map(s => s.id)).toEqual(fixture.steps.map(s => s.id));
      expect(asst.steps?.map(s => s.key)).toEqual(fixture.steps.map(s => s.key));
      expect(asst.approvals).toEqual([{ id: 'appr-1', tool: 'bash', detail: 'ls -la', write: false }]);
      expect(streamingSnap.checklist).toHaveLength(2);
      expect(streamingSnap.checklist[0]?.status).toBe('done');
      expect(getFinalAssistantText(asst)).toBe(answer);

      // Reopen / completed state keeps identical step identity and order.
      const reopened = makeConversation({
        ...conv,
        running: false,
        messages: [
          conv.messages[0]!,
          { ...conv.messages[1]!, status: 'done', approvals: [] },
        ],
      });
      const reopenedSnap = buildConversationSnapshot(reopened);
      expect(reopenedSnap.messages[1]!.steps?.map(s => s.id)).toEqual(fixture.steps.map(s => s.id));
      expect(reopenedSnap.messages[1]!.steps?.map(s => s.key)).toEqual(fixture.steps.map(s => s.key));
      expect(reopenedSnap.messages[1]!.approvals).toBeUndefined();
      expect(getFinalAssistantText(reopenedSnap.messages[1]!)).toBe(answer);
    });
  }

  test('bounds message count, step count, and text lengths', () => {
    const conv = makeConversation({
      id: 'conv-bounded',
      activeAgent: 'claude',
      messages: Array.from({ length: 100 }, (_, i) => ({
        id: `m-${i}`,
        role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
        createdAt: i,
        text: 'a'.repeat(35_000),
        steps: i === 99
          ? Array.from({ length: 150 }, (_, s) => ({
            id: `s-${s}`,
            kind: 'tool' as const,
            title: `step ${s}`,
            detail: 'd'.repeat(2_000),
            state: 'done',
          }))
          : undefined,
      })),
    });

    const first = buildConversationSnapshot(conv);
    expect(first.messages).toHaveLength(20);
    expect(first.messages[0]?.id).toBe('m-80');
    expect(first.truncated).toBe(true);

    const snap = buildConversationSnapshot(conv, 80);
    expect(snap.messages).toHaveLength(80);
    expect(snap.messages[0]?.id).toBe('m-20');
    const last = snap.messages[79]!;
    expect(last.text.length).toBeLessThanOrEqual(32_000);
    expect(last.steps).toHaveLength(120);
    expect(last.steps?.[0]?.id).toBe('s-30');
    expect(last.steps?.[119]?.detail.length).toBeLessThanOrEqual(1_200);
  });
});

describe('createRemoteBrowserStorage', () => {
  test('persists deviceToken in localStorage separately from sessionToken in sessionStorage', () => {
    const origin = 'https://mac-a.tailnet.ts.net';
    const local = createMemoryStorageLike();
    const session = createMemoryStorageLike();
    const storage = createRemoteBrowserStorage(origin, local, session);

    storage.saveDevice({
      deviceId: 'dev-1',
      deviceToken: 'dtok-secret',
      hostId: 'host-a',
      hostName: 'Mac A',
    });
    storage.saveSession('stok-temp');

    expect(local.getItem(deviceStorageKey(origin))).toContain('dtok-secret');
    expect(local.getItem(sessionStorageKey(origin))).toBeNull();
    expect(session.getItem(sessionStorageKey(origin))).toBe('stok-temp');

    // Simulate page refresh where sessionStorage is cleared but localStorage remains.
    const refreshed = createRemoteBrowserStorage(origin, local, createMemoryStorageLike());
    expect(refreshed.loadDevice()).toEqual({
      deviceId: 'dev-1',
      deviceToken: 'dtok-secret',
      hostId: 'host-a',
      hostName: 'Mac A',
    });
    expect(refreshed.loadSession()).toBeNull();
  });

  test('DEVICE_REVOKED wipes device and session while DEVICE_LOCKED clears only session', () => {
    const origin = 'https://mac-b.tailnet.ts.net';
    const local = createMemoryStorageLike();
    const session = createMemoryStorageLike();
    const storage = createRemoteBrowserStorage(origin, local, session);

    storage.saveDevice({ deviceId: 'dev-2', deviceToken: 'dtok-2' });
    storage.saveSession('stok-2');

    expect(storage.handleAuthFailure('DEVICE_LOCKED', 423)).toBe('locked');
    expect(storage.loadSession()).toBeNull();
    expect(storage.loadDevice()).toEqual({ deviceId: 'dev-2', deviceToken: 'dtok-2' });

    storage.saveSession('stok-3');
    expect(storage.handleAuthFailure('DEVICE_REVOKED', 403)).toBe('revoked');
    expect(storage.loadSession()).toBeNull();
    expect(storage.loadDevice()).toBeNull();
  });
});
