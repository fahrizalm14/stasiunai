import { describe, expect, test } from 'bun:test';
import { createPlatform } from '../../src/platform/desktop.js';
import {
  createProcessQueue,
  HIGH_RESERVED_SLOTS,
  MAX_HOST_SLOTS,
  NORMAL_PROC_CAP,
  processPriority,
} from '../../src/platform/process-queue.js';

type SpawnEvent = 'exit' | 'error' | 'stdout' | 'stderr';
type SpawnListener = (...args: unknown[]) => void;

interface SpawnRecord {
  cmd: string;
  args: string[];
  opts: Record<string, unknown> | undefined;
  kills: Array<string | undefined>;
  writes: string[];
  ended: number;
  emit(event: SpawnEvent, ...values: unknown[]): void;
}

interface FakeDesktopOptions {
  onSpawn?: (kind: 'spawn' | 'write', record: SpawnRecord, data?: string) => unknown;
}

function createFakeDesktop({ onSpawn }: FakeDesktopOptions = {}) {
  const spawned: SpawnRecord[] = [];
  const desktop = {
    fs: {},
    childProcess: {
      spawn(cmd: string, args: string[], opts?: Record<string, unknown>) {
        const listeners: Record<SpawnEvent, SpawnListener[]> = { exit: [], error: [], stdout: [], stderr: [] };
        const record: SpawnRecord = {
          cmd,
          args,
          opts,
          kills: [],
          writes: [],
          ended: 0,
          emit(event, ...values) {
            for (const fn of listeners[event] ?? []) fn(...values);
          },
        };
        const child = {
          pid: 1000 + spawned.length,
          stdout: { on(ev: string, fn: SpawnListener) { if (ev === 'data') listeners.stdout.push(fn); } },
          stderr: { on(ev: string, fn: SpawnListener) { if (ev === 'data') listeners.stderr.push(fn); } },
          stdin: {
            async write(data: string) {
              record.writes.push(data);
              if (onSpawn) await onSpawn('write', record, data);
            },
            async end() {
              record.ended += 1;
            },
          },
          on(ev: string, fn: SpawnListener) {
            if (ev === 'exit') listeners.exit.push(fn);
            if (ev === 'error') listeners.error.push(fn);
          },
          async kill(signal?: string) {
            record.kills.push(signal);
          },
        };
        spawned.push(record);
        if (onSpawn) onSpawn('spawn', record);
        return child;
      },
    },
  };
  return { desktop, spawned };
}

describe('platform/process-queue', () => {
  test('classifies sqlite3 as high priority and other commands as normal', () => {
    expect(processPriority('/usr/bin/sqlite3')).toBe('high');
    expect(processPriority('/usr/bin/git')).toBe('normal');
    expect(processPriority('/bin/realpath')).toBe('normal');
  });

  test('limits normal concurrency and reserves slots for high-priority SQLite work', () => {
    const queue = createProcessQueue({ maxHostSlots: 8, highReservedSlots: 2, normalCap: 6 });
    const releases: Array<() => void> = [];
    const order: string[] = [];

    for (let i = 0; i < 8; i++) {
      queue.enqueue('normal', (release) => {
        order.push(`n${i}`);
        releases.push(release);
      });
    }
    // 8 max - 2 reserved = 6 normal active, 2 normal queued.
    expect(queue.stats()).toMatchObject({
      activeNormal: 6,
      queuedNormal: 2,
      activeHigh: 0,
      queuedHigh: 0,
    });

    // High-priority SQLite gets a reserved slot immediately.
    queue.enqueue('high', (release) => {
      order.push('sql1');
      releases.push(release);
    });
    expect(queue.stats()).toMatchObject({ activeHigh: 1, activeNormal: 6 });

    // Queue another high-priority task and free one normal slot: SQLite must run ahead of queued normal tasks.
    queue.enqueue('high', (release) => {
      order.push('sql2');
      releases.push(release);
    });
    expect(order.at(-1)).toBe('sql2');
    expect(queue.stats()).toMatchObject({ activeHigh: 2, activeNormal: 6, activeTotal: 8 });

    // Release one normal slot; queued normal tasks stay blocked while slots are saturated.
    releases[0]();
    expect(queue.stats().activeTotal).toBe(7);
    expect(queue.stats().queuedNormal).toBe(2);

    // Release both high slots; queued normal tasks drain into the budget.
    releases[6]();
    releases[7]();
    expect(queue.stats()).toMatchObject({ activeHigh: 0, activeNormal: 6, queuedNormal: 1 });
  });

  test('accounts for live spawnProc handles in shared host slots', () => {
    const queue = createProcessQueue({ maxHostSlots: 6, highReservedSlots: 2, normalCap: 4 });
    const releaseSpawn1 = queue.trackSpawn();
    const releaseSpawn2 = queue.trackSpawn();
    const releaseSpawn3 = queue.trackSpawn();
    const releaseSpawn4 = queue.trackSpawn();

    // 4 spawns fill maxHostSlots - highReservedSlots, so normal waits.
    const normalTask = queue.enqueue('normal', () => {});
    expect(normalTask.isStarted()).toBe(false);
    expect(queue.stats().queuedNormal).toBe(1);

    // SQLite can still use the reserved slots.
    const highTask = queue.enqueue('high', () => {});
    expect(highTask.isStarted()).toBe(true);

    // Releasing one spawn still leaves activeTotal=4 (3 spawns + 1 high), so normal waits.
    releaseSpawn1();
    releaseSpawn1(); // idempotent
    expect(normalTask.isStarted()).toBe(false);
    expect(queue.stats().activeSpawns).toBe(3);

    // Releasing a second spawn drops activeTotal to 3, leaving reserved headroom for SQLite.
    releaseSpawn2();
    expect(normalTask.isStarted()).toBe(true);
    expect(queue.stats().activeSpawns).toBe(2);

    releaseSpawn3();
    releaseSpawn4();
  });

  test('uses 32 shared host slot defaults', () => {
    expect(MAX_HOST_SLOTS).toBe(32);
    expect(HIGH_RESERVED_SLOTS).toBeGreaterThan(0);
    expect(NORMAL_PROC_CAP).toBeLessThan(MAX_HOST_SLOTS - HIGH_RESERVED_SLOTS);
  });
});

describe('platform/desktop proc.run deadline and stdin handling', () => {
  test('closes stdin even when write rejects', async () => {
    const { desktop, spawned } = createFakeDesktop({
      async onSpawn(kind) {
        if (kind === 'write') throw new Error('EPIPE');
      },
    });
    const platform = await createPlatform(desktop);
    const pending = platform.proc.run('/usr/bin/cat', [], { input: 'halo' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(spawned[0].ended).toBe(1);
    spawned[0].emit('exit', 0, null);
    expect(await pending).toMatchObject({ code: 0, signal: null });
  });

  test('settles after timeout even when exit event is never emitted', async () => {
    const { desktop, spawned } = createFakeDesktop();
    const platform = await createPlatform(desktop);
    const result = await platform.proc.run('/usr/bin/git', ['status'], { timeout: 20 });
    expect(result).toMatchObject({ code: null, signal: 'SIGKILL', truncated: false });
    expect(spawned[0].kills).toEqual(['SIGTERM', 'SIGKILL']);
    expect(spawned[0].ended).toBe(1);
  });

  test('queues normal runs and prioritizes sqlite3 under saturation', async () => {
    const { desktop, spawned } = createFakeDesktop();
    const platform = await createPlatform(desktop);

    const normalRuns = Array.from({ length: NORMAL_PROC_CAP + 3 }, () =>
      platform.proc.run('/usr/bin/git', ['status']));
    expect(spawned.length).toBe(NORMAL_PROC_CAP);

    const sqlRun = platform.proc.run('/usr/bin/sqlite3', ['-json', '--', '/tmp/test.db']);
    expect(spawned.length).toBe(NORMAL_PROC_CAP + 1);
    expect(spawned.at(-1)?.cmd).toBe('/usr/bin/sqlite3');

    for (const record of spawned) record.emit('exit', 0, null);
    await Promise.all([sqlRun, ...normalRuns]);
    expect(spawned.length).toBe(NORMAL_PROC_CAP + 4);
  });
});
