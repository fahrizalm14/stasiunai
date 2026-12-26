import { expect, test } from 'bun:test';
import { createQuotaStore, modelQuota, quotaLevel, quotasFromRows, snapshotRows } from '../../src/core/quota.js';
import { failureKind } from '../../src/core/quota-fetch.js';

const T0 = Date.parse('2026-12-15T02:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const HOUR = 3_600_000;

function memoryStorage() {
  const map = new Map();
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimer: t => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
  };
}

const quota = (agent, windows, updatedAt = iso(T0), label = agent === 'agy' ? 'Gemini' : 'Codex') =>
  ({ agent, updatedAt, groups: [{ label, windows }] });

test('a weekly block outlives a short window that already reset; reset passing means awaiting', () => {
  const data = {
    claude: null, agy: null,
    codex: quota('codex', [
      { kind: '5h', remaining: 0, resetsAt: iso(T0 + HOUR), status: 'blocked' },
      { kind: 'week', remaining: 0, resetsAt: iso(T0 + 48 * HOUR), status: 'blocked' },
    ]),
  };
  const snap = { data, loading: {}, exhausted: {} };
  expect(modelQuota(snap, 'codex', '', T0 + 2 * HOUR)).toMatchObject({ state: 'blocked', resetsAt: iso(T0 + 48 * HOUR) });
  expect(modelQuota(snap, 'codex', '', T0 + 49 * HOUR).state).toBe('awaiting');
  expect(quotaLevel({ ...snap, now: T0 + 49 * HOUR }, 'codex').title).toContain('Menunggu pembaruan kuota');

  const healthy = { ...snap, data: { ...data, codex: quota('codex', [
    { kind: '5h', remaining: 0.7, resetsAt: null, status: 'allowed' },
    { kind: 'week', remaining: 0.15, resetsAt: null, status: 'allowed' },
  ]) } };
  // The indicator shows the lowest window when nothing blocks.
  expect(quotaLevel(healthy, 'codex')).toMatchObject({ remaining: 0.15, tone: 'warning' });
  expect(quotaLevel(healthy, 'codex').title).toContain('Mingguan');
});

test('Antigravity models without a valid group show unknown quota', () => {
  const snap = { data: { claude: null, codex: null, agy: quota('agy', [{ kind: '5h', remaining: 0.5, resetsAt: null, status: 'allowed' }]) }, loading: {}, exhausted: {} };
  expect(modelQuota(snap, 'agy', 'gemini-3-pro').state).toBe('available');
  expect(modelQuota(snap, 'agy', 'mystery-model').state).toBe('unknown');
  expect(quotaLevel(snap, 'agy', 'mystery-model')).toBeNull();
});

test('late or repeated observations never replace newer data, and failures keep the last data with backoff', async () => {
  let now = T0;
  let mode = 'ok';
  let calls = 0;
  const usage = pct => `Gemini Models\tFive Hour Limit Remaining\t${pct}%\t${iso(T0 + HOUR)}`;
  const platform = {
    kind: 'fake',
    fs: { home: async () => '/Users/dev' },
    proc: { run: async () => {
      calls += 1;
      if (mode === 'offline') return { code: 1, stdout: '', stderr: 'connection timed out', signal: null, truncated: false };
      return { code: 0, stdout: usage(mode === 'ok' ? 40 : 90), stderr: '', signal: null, truncated: false };
    } },
  };
  const store = createQuotaStore(platform, { storage: memoryStorage(), now: () => now });
  await store.refresh('agy');
  expect(store.getSnapshot().data.agy.groups[0].windows[0].remaining).toBe(0.4);

  mode = 'offline';
  now += 1000;
  await store.refresh('agy');
  let snap = store.getSnapshot();
  expect(snap.data.agy.groups[0].windows[0].remaining).toBe(0.4);
  expect(snap.stale.agy).toBe(true);
  expect(snap.errors.agy).toBe('network');
  expect(quotaLevel(snap, 'agy', 'gemini-3').title).toContain('Data terakhir');
  const before = calls;
  await store.refresh('agy');
  expect(calls).toBe(before);
  await store.refresh('agy', { force: true });
  expect(calls).toBe(before + 1);

  mode = 'ok';
  now += 60_000;
  await store.refresh('agy');
  snap = store.getSnapshot();
  expect(snap.stale.agy).toBe(false);
  expect(snap.errors.agy).toBe('');

  // A Claude event observed earlier than the stored one is ignored.
  store.recordLimit({ type: 'limit', agent: 'claude', windows: { five_hour: { utilization: 0.2, resetsAt: null, status: 'allowed' } } });
  now -= 10 * 60_000;
  store.recordLimit({ type: 'limit', agent: 'claude', windows: { five_hour: { utilization: 0.9, resetsAt: null, status: 'allowed' } } });
  expect(store.getSnapshot().data.claude.groups[0].windows[0].remaining).toBe(0.8);
});

test('Claude events merge windows and a reset triggers one sync per provider', async () => {
  let now = T0;
  const timers = fakeTimers();
  const runs = [];
  const platform = {
    kind: 'fake',
    fs: { home: async () => '/Users/dev', list: async () => [] },
    proc: { run: async cmd => { runs.push(cmd); return { code: 0, stdout: `Gemini Models\tFive Hour Limit Remaining\t100%\t`, stderr: '', signal: null, truncated: false }; } },
  };
  const store = createQuotaStore(platform, { storage: memoryStorage(), now: () => now, ...timers, pollMs: 1e9 });
  store.recordLimit({ type: 'limit', agent: 'claude', windows: {
    five_hour: { utilization: 1, resetsAt: iso(T0 + HOUR), status: 'rejected' },
    seven_day: { utilization: 0.5, resetsAt: iso(T0 + 72 * HOUR), status: 'allowed' },
  } });
  store.recordLimit({ type: 'limit', agent: 'claude', windows: { five_hour: { utilization: 1, resetsAt: iso(T0 + HOUR), status: 'rejected' } } });
  expect(store.getSnapshot().data.claude.groups[0].windows.map(win => win.kind)).toEqual(['5h', 'week']);
  store.recordLimit({ type: 'limit', agent: 'agy', status: 'blocked', resetsAt: iso(T0 + 2 * HOUR) });
  expect(store.status('claude').state).toBe('blocked');

  store.start();
  await Promise.resolve();
  const resetTimer = timers.timers.at(-1);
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
  const platform = {
    fs: { home: async () => '/tmp', list: async path => path.endsWith('sessions')
      ? [{ name: '2026', isDirectory: true }] : path.endsWith('/01/01')
        ? [{ name: 'rollout-a.jsonl', isFile: true }] : [{ name: '01', isDirectory: true }] },
    proc: { run: async () => ({ code: 0, stdout: JSON.stringify({ timestamp, rate_limits: { primary: { used_percent: 20 } } }) }) },
  };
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
    codex: quota('codex', [{ kind: '5h', remaining: 0.2 }]),
  }));
  const store = createQuotaStore(null, { storage });
  store.start();
  expect(store.status('claude').state).toBe('unknown');
  expect(store.status('codex').window.remaining).toBe(0.2);
  store.stop();
});
