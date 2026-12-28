import { describe, expect, test } from 'bun:test';
import {
  buildLaunchAgentPlist,
  createHostCheckpointStore,
  createReconnectTracker,
  detectRestartInterruptedTurns,
  launchAgentPlistPath,
  RESTART_INTERRUPTED_REASON,
} from '../../src/core/remote/background-service.js';
import type { ActiveTurnCheckpoint, RemoteStorageAdapter } from '../../src/core/remote/types.js';

function memoryStorage(initial: string | null = null): RemoteStorageAdapter & { get: () => string | null } {
  let value = initial;
  return {
    read: async () => value,
    write: async (data: string) => { value = data; },
    get: () => value,
  };
}

describe('Stage 2 background service & reconnect', () => {
  test('generates safe macOS LaunchAgent plist with absolute paths and XML escaping', () => {
    const plistPath = launchAgentPlistPath('/Users/demo', 'id.stasiunai.host');
    expect(plistPath).toBe('/Users/demo/Library/LaunchAgents/id.stasiunai.host.plist');

    const plist = buildLaunchAgentPlist({
      executablePath: '/Applications/StasiunAI.app/Contents/MacOS/StasiunAI',
      homeDir: '/Users/demo',
      args: ['--background-host', '--flag=a&b<c>'],
      runAtLoad: true,
      keepAlive: true,
    });
    expect(plist).toContain('<string>/Applications/StasiunAI.app/Contents/MacOS/StasiunAI</string>');
    expect(plist).toContain('<string>--flag=a&amp;b&lt;c&gt;</string>');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>KeepAlive</key>\n  <true/>');
    expect(plist).not.toContain('/bin/sh');

    expect(() => buildLaunchAgentPlist({
      executablePath: 'relative/bin',
      homeDir: '/Users/demo',
    })).toThrow();
    expect(() => launchAgentPlistPath('/Users/demo', '../bad')).toThrow();
  });

  test('reconnect tracker loads missed events once without duplicates', () => {
    const tracker = createReconnectTracker();
    expect(tracker.nextFromSeq('turn-1')).toBe(0);

    expect(tracker.accept({ turnId: 'turn-1', seq: 0, eventId: 'e0' })).toBe(true);
    expect(tracker.accept({ turnId: 'turn-1', seq: 1, eventId: 'e1' })).toBe(true);
    expect(tracker.nextFromSeq('turn-1')).toBe(2);

    // Duplicate replay after reconnect must be dropped.
    expect(tracker.accept({ turnId: 'turn-1', seq: 0, eventId: 'e0' })).toBe(false);
    expect(tracker.accept({ turnId: 'turn-1', seq: 1, eventId: 'e1-alt' })).toBe(false);
    expect(tracker.accept({ turnId: 'turn-1', seq: 2, eventId: 'e1' })).toBe(false);

    // Missed event continues cleanly.
    expect(tracker.accept({ turnId: 'turn-1', seq: 2, eventId: 'e2' })).toBe(true);
    expect(tracker.lastSeq('turn-1')).toBe(2);
    expect(tracker.nextFromSeq('turn-1')).toBe(3);

    tracker.clear('turn-1');
    expect(tracker.nextFromSeq('turn-1')).toBe(0);
  });

  test('marks running turns from previous computer boot as interrupted while retaining same-boot turns', async () => {
    const previousTurns: ActiveTurnCheckpoint[] = [
      {
        turnId: 't-old-boot',
        conversationId: 'c1',
        assistantMessageId: 'a1',
        agent: 'claude',
        lastSeq: 5,
        bootId: 'boot-1',
        status: 'running',
        updatedAt: 100,
      },
      {
        turnId: 't-done',
        conversationId: 'c2',
        assistantMessageId: 'a2',
        agent: 'codex',
        lastSeq: 12,
        bootId: 'boot-1',
        status: 'done',
        updatedAt: 200,
      },
    ];

    const quick = detectRestartInterruptedTurns('boot-2', previousTurns, 500);
    expect(quick.interrupted).toHaveLength(1);
    expect(quick.interrupted[0]).toMatchObject({
      turnId: 't-old-boot',
      status: 'interrupted',
      interruptedReason: RESTART_INTERRUPTED_REASON,
    });
    expect(quick.retained).toHaveLength(1);
    expect(quick.retained[0].turnId).toBe('t-done');

    const storage = memoryStorage(JSON.stringify({ bootId: 'boot-1', turns: previousTurns, updatedAt: 200 }));
    const store = createHostCheckpointStore(storage, 'boot-2');
    const recovered = await store.loadAndRecover(1000);
    expect(recovered.interrupted).toHaveLength(1);
    expect(store.shouldKeepAliveOnClose(true)).toBe(true);
    expect(store.shouldKeepAliveOnClose(false)).toBe(false);

    // Same-boot reload keeps newly started running turns active.
    await store.upsertTurn({
      turnId: 't-live',
      conversationId: 'c3',
      assistantMessageId: 'a3',
      agent: 'agy',
      lastSeq: 3,
      status: 'running',
    }, 1100);
    const sameBootStore = createHostCheckpointStore(storage, 'boot-2');
    const sameBoot = await sameBootStore.loadAndRecover(1200);
    expect(sameBoot.interrupted).toHaveLength(0);
    expect(sameBoot.retained.some(t => t.turnId === 't-live' && t.status === 'running')).toBe(true);
  });
});
