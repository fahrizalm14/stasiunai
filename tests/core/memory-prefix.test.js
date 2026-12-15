import { expect, test } from 'bun:test';
import { estimateTokens } from '../../src/core/memory/limits.js';
import {
  buildStablePrefix, composeContext, diffStablePrefix, replaySession, serializeScope, serializeSession, sessionLines,
} from '../../src/core/memory/prefix.js';

const mem = (name, extra = {}) => ({ name, type: 'user', description: `Fakta ${name}`, body: '', ...extra });
let n = 0;
const row = (kind, text, extra = {}) => ({
  id: `r${++n}`, seq: n, conversationId: 'c', kind, targetId: null, text, status: 'active', origin: 'manual',
  suggestedScope: null, createdAt: 1000 + n, ...extra,
});

function shuffle(list, seed) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    seed = (seed * 9301 + 49297) % 233280;
    const j = Math.floor((seed / 233280) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

test('serialization is byte-identical for the same memories in any order, without timestamps', () => {
  const list = [mem('c'), mem('a', { body: 'Alasan.\nCara pakai.' }), mem('b', { created: 1700000000000, origin: 'auto', approved: true })];
  const first = serializeScope(list, 'Memori global:');
  for (let seed = 1; seed < 20; seed += 1) expect(serializeScope(shuffle(list, seed), 'Memori global:')).toBe(first);
  expect(first).toBe('Memori global:\n- a: Fakta a\n  Alasan.\n  Cara pakai.\n- b: [Ekstraksi chat disetujui] Fakta b\n- c: Fakta c\n');
  expect(first).not.toMatch(/1700000000000|auto/);
  const same = buildStablePrefix({ global: list, project: [mem('p')] }).text;
  expect(buildStablePrefix({ global: shuffle(list, 7), project: [mem('p')] }).text).toBe(same);
});

test('same name is ordered by id; pending memories are never serialized', () => {
  const a = serializeScope([mem('x', { id: '2', description: 'dua' }), mem('x', { id: '1', description: 'satu' })], 'T');
  expect(a).toBe('T\n- x: satu\n- x: dua\n');
  expect(serializeScope([mem('a', { status: 'pending' })], 'T')).toBe('');
});

test('changing session notes never changes the Global and Project bytes', () => {
  const stable = buildStablePrefix({ global: [mem('g')], project: [mem('p')] }).text;
  const one = composeContext(stable, [row('fact', 'Satu')]);
  const two = composeContext(stable, [row('fact', 'Satu'), row('fact', 'Dua')]);
  expect(one.startsWith(stable)).toBe(true);
  expect(two.startsWith(one)).toBe(true);
  expect(stable.indexOf('Memori global:')).toBeLessThan(stable.indexOf('Memori proyek:'));
});

test('session log is append-only: corrections add lines at the end and pending rows are skipped', () => {
  const fact = row('fact', 'Pakai tab');
  const rows = [fact, row('fact', 'Saran', { status: 'pending', origin: 'auto' })];
  const before = serializeSession(rows);
  const after = serializeSession([...rows, row('correction', 'Pakai spasi', { targetId: fact.id })]);
  expect(after.startsWith(before)).toBe(true);
  expect(after).toContain('- Koreksi: "Pakai tab" menjadi "Pakai spasi"');
  expect(before).not.toContain('Saran');
  const removed = [fact, row('correction', '', { targetId: fact.id })];
  expect(sessionLines(removed).at(-1)).toBe('- Abaikan: "Pakai tab"');
  expect(replaySession(removed)).toEqual([]);
});

test('full content under the threshold, one-line index above it', () => {
  const small = buildStablePrefix({ global: [mem('a', { body: 'Isi panjang.' })] });
  expect(small.mode).toBe('full');
  expect(small.text).toContain('Isi panjang.');
  const big = Array.from({ length: 10 }, (_, i) => mem(`m${i}`, { body: 'x'.repeat(800) }));
  const index = buildStablePrefix({ global: big, project: [mem('p', { body: 'y'.repeat(500) })], projectId: 'p1', threshold: 1500 });
  expect(index.mode).toBe('index');
  expect(index.text).not.toContain('xxxx');
  expect(index.text).toContain('- m0: Fakta m0');
  expect(index.text).toContain('projects/p1/');
  expect(estimateTokens('abcd')).toBe(1);
  expect(estimateTokens('abcde')).toBe(2);
});

test('composeContext compacts edited and removed session rows for new sessions', () => {
  const stable = buildStablePrefix({ global: [mem('g')] }).text;
  const f1 = row('fact', 'Pakai tab');
  const f2 = row('fact', 'Sementara saja');
  const rows = [
    f1, f2,
    row('correction', 'Pakai spasi', { targetId: f1.id }),
    row('correction', '', { targetId: f2.id }),
  ];
  const ctx = composeContext(stable, rows);
  expect(ctx).toContain('- Pakai spasi');
  expect(ctx).not.toContain('Koreksi:');
  expect(ctx).not.toContain('Abaikan:');
  expect(ctx).not.toContain('Sementara saja');
});

test('diffStablePrefix returns only added, changed, and removed entries', () => {
  const prev = buildStablePrefix({ global: [mem('a'), mem('b')], includeAppNote: false }).text;
  const next = buildStablePrefix({
    global: [mem('a'), mem('b', { description: 'Fakta b baru' }), mem('c')],
    includeAppNote: false,
  }).text;
  const delta = diffStablePrefix(prev, next);
  expect(delta).not.toContain('- a:');
  expect(delta).toContain('- b: Fakta b baru');
  expect(delta).toContain('- c: Fakta c');

  const removed = buildStablePrefix({ global: [mem('a')], includeAppNote: false }).text;
  const rmDelta = diffStablePrefix(prev, removed);
  expect(rmDelta).not.toContain('- a:');
  expect(rmDelta).toContain('- Abaikan: b');
});
