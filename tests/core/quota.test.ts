import { describe, expect, test } from 'bun:test';
import * as claude from '../../src/core/agents/claude.js';
import {
  createQuotaStore,
  fromClaudeLimit,
  isAgentQuotaExhausted,
  parseAgyUsage,
  parseCodexRateLimits,
  selectAgyGroup,
} from '../../src/core/quota.js';
import type { DirEntry } from '../../src/platform/contract.js';
import { mockExecResult, mockPlatform } from '../platform/mock.js';

type QuotaLimitEvent = Parameters<typeof fromClaudeLimit>[0];

const NOW = Date.parse('2026-12-15T02:30:00.000Z');

const REAL_AGY_USAGE = [
  'Gemini Models\tWeekly Limit Remaining\t25%\t2026-12-19T17:31:04Z',
  'Gemini Models\tFive Hour Limit Remaining\t69%\t2026-12-15T05:39:13Z',
  'Claude and GPT models\tWeekly Limit Remaining\t31%\t',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
].join('\n');

const REAL_CLAUDE_RATE_LIMIT = JSON.stringify({
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'allowed',
    resetsAt: 1797283800,
    rateLimitType: 'five_hour',
    unifiedWindows: {
      five_hour: { utilization: 0.15, resetsAt: 1797283800, status: 'allowed' },
      seven_day: { utilization: 0.13, resetsAt: 1797843600, status: 'allowed' },
    },
  },
});

const REAL_CODEX_LINE = JSON.stringify({
  type: 'event_msg',
  payload: {
    type: 'token_count',
    rate_limits: {
      limit_id: 'codex',
      primary: { used_percent: 37.0, window_minutes: 300, resets_at: 1797308775 },
      secondary: { used_percent: 20.0, window_minutes: 10080, resets_at: 1797668318 },
    },
  },
});

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => { map.clear(); },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (k: string) => (map.has(k) ? map.get(k) ?? null : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
  };
}

describe('parseAgyUsage', () => {
  test('parses real TAB-separated output including empty reset columns and orders windows', () => {
    const parsed = parseAgyUsage(REAL_AGY_USAGE, NOW);
    expect(parsed).toEqual({
      agent: 'agy',
      updatedAt: new Date(NOW).toISOString(),
      groups: [
        {
          label: 'Gemini',
          windows: [
            { kind: '5h', remaining: 0.69, resetsAt: '2026-12-15T05:39:13.000Z', status: 'allowed' },
            { kind: 'week', remaining: 0.25, resetsAt: '2026-12-19T17:31:04.000Z', status: 'allowed' },
          ],
        },
        {
          label: 'Claude & GPT',
          windows: [
            { kind: '5h', remaining: 1, resetsAt: null, status: 'allowed' },
            { kind: 'week', remaining: 0.31, resetsAt: null, status: 'allowed' },
          ],
        },
      ],
    });
  });

  test('ignores malformed lines and returns null when nothing is valid', () => {
    const noisy = [
      'header without tabs',
      'Gemini Models\tUnknown Window\t50%\t',
      'Gemini Models\tFive Hour Limit Remaining\tnot-a-pct\t',
      '\x1b[32mGemini Models\tFive Hour Limit Remaining\t0%\tbad-date\x1b[0m',
    ].join('\n');
    const parsed = parseAgyUsage(noisy, NOW);
    expect(parsed?.groups).toEqual([
      {
        label: 'Gemini',
        windows: [{ kind: '5h', remaining: 0, resetsAt: null, status: 'blocked' }],
      },
    ]);
    expect(parseAgyUsage('Gemini 4 Neon  80% remaining\n', NOW)).toBeNull();
    expect(parseAgyUsage('', NOW)).toBeNull();
  });

  test('selectAgyGroup picks Claude & GPT for claude/gpt models and Gemini otherwise', () => {
    const parsed = parseAgyUsage(REAL_AGY_USAGE, NOW);
    expect(selectAgyGroup(parsed, 'gemini-4-neon-medium')?.label).toBe('Gemini');
    expect(selectAgyGroup(parsed, 'claude-sonnet-4-5')?.label).toBe('Claude & GPT');
    expect(selectAgyGroup(parsed, 'gpt-5-codex')?.label).toBe('Claude & GPT');
  });
});

describe('parseCodexRateLimits', () => {
  test('extracts latest valid rate_limits and converts used_percent to remaining', () => {
    const tail = [
      '{"type":"event_msg","payload":{"rate_limits":{"primary":{"used_percent":10,"resets_at":1797000000}}}}',
      '{broken json with "rate_limits"',
      REAL_CODEX_LINE,
      '{"type":"event_msg","payload":{"rate_limits":null}}',
      'not json at all',
    ].join('\n');

    const parsed = parseCodexRateLimits(tail, NOW);
    expect(parsed).toEqual({
      agent: 'codex',
      updatedAt: new Date(NOW).toISOString(),
      groups: [
        {
          label: 'Codex',
          windows: [
            { kind: '5h', remaining: 0.63, resetsAt: new Date(1797308775 * 1000).toISOString(), status: 'allowed', windowMinutes: 300, limitId: 'codex' },
            { kind: 'week', remaining: 0.8, resetsAt: new Date(1797668318 * 1000).toISOString(), status: 'allowed', windowMinutes: 10080, limitId: 'codex' },
          ],
        },
      ],
    });
  });

  test('returns null on broken or empty input', () => {
    expect(parseCodexRateLimits('{"rate_limits": null}\n{bad')).toBeNull();
    expect(parseCodexRateLimits('')).toBeNull();
  });
});

describe('fromClaudeLimit', () => {
  test('converts Claude rate_limit_event windows utilization to remaining', () => {
    const events = claude.parseLine(REAL_CLAUDE_RATE_LIMIT, {});
    expect(events).toHaveLength(1);
    const limit = events[0];
    expect(limit.type).toBe('limit');
    if (limit.type !== 'limit') throw new Error('Expected limit event');
    expect((limit.windows as Record<string, unknown> | undefined)?.five_hour).toEqual({
      utilization: 0.15,
      resetsAt: new Date(1797283800 * 1000).toISOString(),
      status: 'allowed',
    });

    const quota = fromClaudeLimit(limit as QuotaLimitEvent, NOW);
    expect(quota).toEqual({
      agent: 'claude',
      updatedAt: new Date(NOW).toISOString(),
      groups: [
        {
          label: 'Claude',
          windows: [
            { kind: '5h', remaining: 0.85, resetsAt: new Date(1797283800 * 1000).toISOString(), status: 'allowed' },
            { kind: 'week', remaining: 0.87, resetsAt: new Date(1797843600 * 1000).toISOString(), status: 'allowed' },
          ],
        },
      ],
    });
  });

  test('handles rejected/blocked fallback limit event without windows', () => {
    const quota = fromClaudeLimit({
      type: 'limit',
      agent: 'claude',
      utilization: null,
      resetsAt: '2026-12-15T10:00:00.000Z',
      status: 'rejected',
    }, NOW);
    expect(quota?.groups[0].windows).toEqual([
      { kind: '5h', remaining: null, resetsAt: '2026-12-15T10:00:00.000Z', status: 'rejected' },
    ]);
  });
});

describe('createQuotaStore', () => {
  test('persists Claude limit to localStorage and restores on reload', () => {
    const storage = memoryStorage();
    const store1 = createQuotaStore(null, { storage, now: () => NOW });
    const [limit] = claude.parseLine(REAL_CLAUDE_RATE_LIMIT, {});
    if (limit.type !== 'limit') throw new Error('Expected limit event');
    store1.recordLimit(limit as QuotaLimitEvent);

    expect(storage.getItem('stasiunai:quota')).toContain('"remaining":0.85');

    const store2 = createQuotaStore(null, { storage, now: () => NOW });
    expect(store2.getSnapshot().data.claude?.groups[0].windows[0].remaining).toBe(0.85);
  });

  test('refreshes Codex via fs.list descending + /usr/bin/tail and Agy without overlap', async () => {
    const storage = memoryStorage();
    const calls: Array<[string, string[]]> = [];
    let releaseAgy: () => void = () => {};
    const agyGate = new Promise<void>((resolve) => { releaseAgy = resolve; });

    const dirs: Record<string, DirEntry[]> = {
      '/Users/dev/.codex/sessions': [
        { name: '2025', isDirectory: true, isFile: false, isSymbolicLink: false },
        { name: '2026', isDirectory: true, isFile: false, isSymbolicLink: false },
      ],
      '/Users/dev/.codex/sessions/2026': [
        { name: '11', isDirectory: true, isFile: false, isSymbolicLink: false },
        { name: '12', isDirectory: true, isFile: false, isSymbolicLink: false },
      ],
      '/Users/dev/.codex/sessions/2026/12': [
        { name: '14', isDirectory: true, isFile: false, isSymbolicLink: false },
        { name: '15', isDirectory: true, isFile: false, isSymbolicLink: false },
      ],
      '/Users/dev/.codex/sessions/2026/12/15': [
        { name: 'rollout-2026-12-15T08-00-00-old.jsonl', isDirectory: false, isFile: true, isSymbolicLink: false },
        { name: 'rollout-2026-12-15T09-30-00-new.jsonl', isDirectory: false, isFile: true, isSymbolicLink: false },
      ],
    };

    const platform = mockPlatform({
      fs: {
        home: async () => '/Users/dev',
        exists: async () => true,
        list: async (path) => {
          if (!dirs[path]) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return dirs[path];
        },
      },
      proc: {
        run: async (cmd, args) => {
          calls.push([cmd, args]);
          if (cmd === '/usr/bin/tail') {
            return mockExecResult({ stdout: REAL_CODEX_LINE });
          }
          if (cmd === '/Users/dev/.local/bin/agy') {
            await agyGate;
            return mockExecResult({ stdout: REAL_AGY_USAGE });
          }
          throw new Error(`unexpected cmd ${cmd}`);
        },
      },
    });

    const store = createQuotaStore(platform, { storage, now: () => NOW });

    // Non-overlapping agy refresh: two concurrent calls should spawn only one process.
    const p1 = store.refresh('agy');
    const p2 = store.refresh('agy');
    expect(store.getSnapshot().loading.agy).toBe(true);
    releaseAgy();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(calls.filter(([cmd]) => cmd.endsWith('/agy'))).toHaveLength(1);
    expect(store.getSnapshot().loading.agy).toBe(false);
    expect(store.getSnapshot().data.agy?.groups).toHaveLength(2);

    // Codex refresh picks newest year/month/day/file and runs /usr/bin/tail -n 400 <abs>.
    const codexQuota = await store.refresh('codex');
    expect(codexQuota?.groups[0].windows[0].remaining).toBe(0.63);
    expect(calls).toContainEqual([
      '/usr/bin/tail',
      ['-n', '400', '/Users/dev/.codex/sessions/2026/12/15/rollout-2026-12-15T09-30-00-new.jsonl'],
    ]);
  });

  test('returns null cleanly when platform commands fail or files are missing', async () => {
    const storage = memoryStorage();
    const failingPlatform = mockPlatform({
      fs: {
        home: async () => '/Users/dev',
        list: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      },
      proc: {
        run: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      },
    });

    const store = createQuotaStore(failingPlatform, { storage, now: () => NOW });
    expect(await store.refresh('agy')).toBeNull();
    expect(await store.refresh('codex')).toBeNull();
    expect(store.getSnapshot().data).toEqual({ claude: null, codex: null, agy: null });
  });

  test('marks agent exhausted on rejected/blocked limit event', () => {
    const storage = memoryStorage();
    const store = createQuotaStore(null, { storage, now: () => NOW });
    store.recordLimit({ type: 'limit', agent: 'codex', status: 'blocked', utilization: null, resetsAt: null });
    expect(isAgentQuotaExhausted(store.getSnapshot(), 'codex')).toBe(true);
    expect(isAgentQuotaExhausted(store.getSnapshot(), 'claude')).toBe(false);
  });
});

test('Claude weekly updates without unified windows never replace the five-hour window', () => {
  const store = createQuotaStore(null, { storage: null, now: () => NOW });
  store.recordLimit({ agent: 'claude', utilization: 0.25, status: 'allowed' });
  const [event] = claude.parseLine(JSON.stringify({ type: 'rate_limit_event',
    rate_limit_info: { rateLimitType: 'seven_day', status: 'rejected', utilization: 1 } }), {});
  if (event.type !== 'limit') throw new Error('Expected limit event');
  store.recordLimit(event as QuotaLimitEvent);
  expect(store.status('claude')?.window?.kind).toBe('week');
  expect(store.status('claude')?.group?.windows.find(win => win.kind === '5h')?.remaining).toBe(0.75);
});
