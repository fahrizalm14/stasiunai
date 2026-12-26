import { expect, test } from 'bun:test';
import {
  createQuotaStore, modelQuota, quotaLevel, quotasFromRows, snapshotRows,
  type AgentId, type AgentQuota, type QuotaSnapshot, type QuotaWindow,
} from '../../src/core/quota.js';
import { failureKind } from '../../src/core/quota-fetch.js';
import { mockExecResult, mockPlatform, must } from '../platform/mock.js';

const T0 = Date.parse('2026-12-15T02:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3_600_000;

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => { map.clear(); },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: k => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
  };
}

interface FakeTimer { fn: () => void; ms: number }

function fakeTimers() {
  const timers: FakeTimer[] = [];
  return {
    timers,
    setTimer: ((fn: () => void, ms?: number) => {
      const t: FakeTimer = { fn, ms: ms ?? 0 };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimer: ((t: ReturnType<typeof setTimeout>) => {
      const i = timers.indexOf(t as unknown as FakeTimer);
      if (i >= 0) timers.splice(i, 1);
    }) as typeof clearTimeout,
  };
}

const quota = (agent: AgentId, windows: QuotaWindow[], updatedAt = iso(T0), label = agent === 'agy' ? 'Gemini' : 'Codex'): AgentQuota =>
  ({ agent, updatedAt, groups: [{ label, windows }] });

const emptyFlags = (): Record<AgentId, boolean> => ({ claude: false, codex: false, agy: false });

test('a weekly block outlives a short window that already reset; reset passing means awaiting', () => {
  const data = {
    claude: null, agy: null,
    codex: quota('codex', [
      { kind: '5h', remaining: 0, resetsAt: iso(T0 + HOUR), status: 'blocked' },
      { kind: 'week', remaining: 0, resetsAt: iso(T0 + 48 * HOUR), status: 'blocked' },
    ]),
  };
  const snap: QuotaSnapshot = { data, loading: emptyFlags(), exhausted: emptyFlags() };
  expect(modelQuota(snap, 'codex', '', T0 + 2 * HOUR)).toMatchObject({ state: 'blocked', resetsAt: iso(T0 + 48 * HOUR) });
  expect(modelQuota(snap, 'codex', '', T0 + 49 * HOUR).state).toBe('awaiting');
  expect(must(quotaLevel({ ...snap, now: T0 + 49 * HOUR }, 'codex'), 'quota level').title).toContain('Menunggu pembaruan kuota');

  const healthy: QuotaSnapshot = { ...snap, data: { ...data, codex: quota('codex', [
    { kind: '5h', remaining: 0.7, resetsAt: null, status: 'allowed' },
    { kind: 'week', remaining: 0.15, resetsAt: null, status: 'allowed' },
  ]) } };
  // The indicator shows the lowest window when nothing blocks.
  expect(quotaLevel(healthy, 'codex')).toMatchObject({ remaining: 0.15, tone: 'warning' });
  expect(must(quotaLevel(healthy, 'codex'), 'quota level').title).toContain('Mingguan');
});

test('Antigravity models without a valid group show unknown quota', () => {
  const snap: QuotaSnapshot = {
    data: { claude: null, codex: null, agy: quota('agy', [{ kind: '5h', remaining: 0.5, resetsAt: null, status: 'allowed' }]) },
    loading: emptyFlags(),
    exhausted: emptyFlags(),
  };
  expect(modelQuota(snap, 'agy', 'gemini-3-pro').state).toBe('available');
  expect(modelQuota(snap, 'agy', 'mystery-model').state).toBe('unknown');
  expect(quotaLevel(snap, 'agy', 'mystery-model')).toBeNull();
});

test('late or repeated observations never replace newer data, and failures keep the last data with backoff', async () => {
  let now = T0;
  let mode: 'ok' | 'offline' | 'high' = 'ok';
  let calls = 0;
  const usage = (pct: number) => `Gemini Models\tFive Hour Limit Remaining\t${pct}%\t${iso(T0 + HOUR)}`;
  const platform = mockPlatform({
    fs: { home: async () => '/Users/dev', exists: async () => true },
    proc: {
      run: async () => {
        calls += 1;
        if (mode === 'offline') return mockExecResult({ code: 1, stderr: 'connection timed out' });
        return mockExecResult({ code: 0, stdout: usage(mode === 'ok' ? 40 : 90) });
      },
    },
  });
  const store = createQuotaStore(platform, { storage: memoryStorage(), now: () => now });
  await store.refresh('agy');
  expect(store.getSnapshot().data.agy?.groups[0].windows[0].remaining).toBe(0.4);

  mode = 'offline';
  now += 1000;
  await store.refresh('agy');
  let snap = store.getSnapshot();
  expect(snap.data.agy?.groups[0].windows[0].remaining).toBe(0.4);
  expect(snap.stale?.agy).toBe(true);
  expect(snap.errors?.agy).toBe('network');
  expect(must(quotaLevel(snap, 'agy', 'gemini-3'), 'quota level').title).toContain('Data terakhir');
  const before = calls;
  await store.refresh('agy');
  expect(calls).toBe(before);
  await store.refresh('agy', { force: true });
  expect(calls).toBe(before + 1);

  mode = 'ok';
  now += 60_000;
  await store.refresh('agy');
  snap = store.getSnapshot();
  expect(snap.stale?.agy).toBe(false);
  expect(snap.errors?.agy).toBe('');

  // A Claude event observed earlier than the stored one is ignored.
  store.recordLimit({ type: 'limit', agent: 'claude', windows: { five_hour: { utilization: 0.2, resetsAt: null, status: 'allowed' } } });
  now -= 10 * 60_000;
  store.recordLimit({ type: 'limit', agent: 'claude', windows: { five_hour: { utilization: 0.9, resetsAt: null, status: 'allowed' } } });
  expect(store.getSnapshot().data.claude?.groups[0].windows[0].remaining).toBe(0.8);
});

test('Claude events merge windows and a reset triggers one sync per provider', async () => {
  let now = T0;
  const timers = fakeTimers();
  const runs: string[] = [];
  const platform = mockPlatform({
    fs: { home: async () => '/Users/dev', list: async () => [] },
    proc: {
      run: async cmd => {
        runs.push(cmd);
        return mockExecResult({ code: 0, stdout: 'Gemini Models\tFive Hour Limit Remaining\t100%\t' });
      },
    },
  });
  const store = createQuotaStore(platform, { storage: memoryStorage(), now: () => now, ...timers, pollMs: 1e9 });
  store.recordLimit({ type: 'limit', agent: 'claude', windows: {
    five_hour: { utilization: 1, resetsAt: iso(T0 + HOUR), status: 'rejected' },
    seven_day: { utilization: 0.5, resetsAt: iso(T0 + 72 * HOUR), status: 'allowed' },
  } });
  store.recordLimit({ type: 'limit', agent: 'claude', windows: { five_hour: { utilization: 1, resetsAt: iso(T0 + HOUR), status: 'rejected' } } });
  expect(store.getSnapshot().data.claude?.groups[0].windows.map(win => win.kind)).toEqual(['5h', 'week']);
  store.recordLimit({ type: 'limit', agent: 'agy', status: 'blocked', resetsAt: iso(T0 + 2 * HOUR) });
  expect(store.status('claude').state).toBe('blocked');

  store.start();
  await Promise.resolve();
  const resetTimer = must(timers.timers.at(-1), 'reset timer');
  expect(resetTimer.ms).toBe(HOUR + 1000);
  runs.length = 0;
  now = T0 + HOUR + 1000;
  resetTimer.fn();
  // Claude data updates only on use: it now waits for a new observation.
  expect(store.status('claude').state).toBe('awaiting');
  expect(runs).toHaveLength(0);
  store.stop();
});

test('snapshot rows round-trip and failure kinds separate sign-in and network problems', () => {
  const original = quota('codex', [{ kind: '5h', remaining: 0.3, resetsAt: iso(T0), status: 'allowed', windowMinutes: 300 }]);
  const rows = snapshotRows({ ...original, source: 'rollout' }).map(row => ({ ...row, receivedAt: T0 }));
  expect(quotasFromRows(rows).codex).toMatchObject({ updatedAt: iso(T0), source: 'rollout', groups: original.groups });
  expect(failureKind('Error: not logged in')).toBe('auth');
  expect(failureKind('ETIMEDOUT')).toBe('network');
  expect(failureKind('boom')).toBe('error');
});

test('a cached rollout cannot lift a newer Codex rejection until a fresh reading arrives', async () => {
  let timestamp = iso(T0 - HOUR);
  const platform = mockPlatform({
    fs: {
      home: async () => '/tmp',
      list: async path => path.endsWith('sessions')
        ? [{ name: '2026', isDirectory: true, isFile: false, isSymbolicLink: false }]
        : path.endsWith('/01/01')
          ? [{ name: 'rollout-a.jsonl', isDirectory: false, isFile: true, isSymbolicLink: false }]
          : [{ name: '01', isDirectory: true, isFile: false, isSymbolicLink: false }],
    },
    proc: { run: async () => mockExecResult({ code: 0, stdout: JSON.stringify({ timestamp, rate_limits: { primary: { used_percent: 20 } } }) }) },
  });
  const store = createQuotaStore(platform, { storage: null, now: () => T0 });
  store.recordLimit({ agent: 'codex', status: 'blocked', resetsAt: iso(T0 + HOUR) });
  await store.refresh('codex');
  expect(store.status('codex').state).toBe('blocked');
  timestamp = iso(T0 + 1000);
  await store.refresh('codex');
  expect(store.status('codex').state).toBe('available');
});

test('malformed cached windows cannot prevent startup or hide a valid provider', () => {
  const storage = memoryStorage();
  storage.setItem('stasiunai:quota', JSON.stringify({
    claude: { agent: 'claude', groups: [null] },
    codex: quota('codex', [{ kind: '5h', remaining: 0.2, resetsAt: null, status: 'allowed' }]),
  }));
  const store = createQuotaStore(null, { storage });
  store.start();
  expect(store.status('claude').state).toBe('unknown');
  expect(store.status('codex').window?.remaining).toBe(0.2);
  store.stop();
});
