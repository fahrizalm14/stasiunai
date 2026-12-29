import { expect, test } from 'bun:test';
import { estimateTokens } from '../../src/core/memory/limits.js';
import {
  APP_INSTRUCTION_VERSION, APP_NOTE, buildStablePrefix, composeContext, diffStablePrefix, replaySession, serializeScope, serializeSession, sessionLines,
  type PrefixMemory,
} from '../../src/core/memory/prefix.js';

import type { SessionMemoryRow } from '../../src/core/store/session-memories.js';

const mem = (name: string, extra: Partial<PrefixMemory> = {}): PrefixMemory => ({
  name, type: 'user', description: `Fakta ${name}`, body: '', ...extra,
});
let n = 0;
const row = (kind: SessionMemoryRow['kind'], text: string, extra: Partial<SessionMemoryRow> = {}): SessionMemoryRow => ({
  id: `r${++n}`, seq: n, conversationId: 'c', kind, targetId: null, text, status: 'active', origin: 'manual',
  suggestedScope: null, createdAt: 1000 + n, ...extra,
});

function shuffle<T>(list: T[], seed: number): T[] {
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
  const big = Array.from({ length: 10 }, (_, i) => mem(`m${i}`, { type: 'reference', body: 'x'.repeat(800) }));
  const index = buildStablePrefix({ global: big, project: [mem('p', { type: 'project', body: 'y'.repeat(500) })], projectId: 'p1', threshold: 1500 });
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

// Stage E: index mode keeps user rules in full, indexes project detail, and stays isolated per project.
const STAGE_E_BIG = 'y'.repeat(1200);

test('stage E: the full/index boundary sits exactly at 1500 estimated tokens', () => {
  const size = (length: number) => estimateTokens(serializeScope([mem('a', { body: 'x'.repeat(length) })], 'Memori global:'));
  let fit = 0;
  for (let length = 1; length <= 8000 && size(length) <= 1500; length += 1) fit = length;
  expect(size(fit)).toBe(1500);
  expect(size(fit + 1)).toBe(1501);
  expect(buildStablePrefix({ global: [mem('a', { body: 'x'.repeat(fit) })] }).mode).toBe('full');
  expect(buildStablePrefix({ global: [mem('a', { body: 'x'.repeat(fit + 1) })] }).mode).toBe('index');
});

test('stage E: index mode keeps user and feedback rules in full and indexes only reference detail', () => {
  const global = [
    mem('aturan-bahasa', { type: 'user', description: 'Bahasa Indonesia', body: 'ATURAN_PENGGUNA_TETAP' }),
    mem('aturan-tes', { type: 'feedback', description: 'Jalankan tes', body: 'ATURAN_UMPAN_BALIK_TETAP' }),
    ...Array.from({ length: 6 }, (_, i) => mem(`ref-${i}`, { type: 'reference', description: `Referensi ${i}`, body: `DETAIL_REF_${i} ${STAGE_E_BIG}` })),
  ];
  const prefix = buildStablePrefix({ global, project: [], projectId: 'p1' });
  expect(prefix.mode).toBe('index');
  expect(prefix.text).toContain('ATURAN_PENGGUNA_TETAP');
  expect(prefix.text).toContain('ATURAN_UMPAN_BALIK_TETAP');
  expect(prefix.text).toContain('- ref-0: Referensi 0');
  expect(prefix.text).not.toContain('DETAIL_REF_0');
});

test('stage E: two projects with different facts never leak into each other, and global rules reach both', () => {
  const global = [mem('bersama', { type: 'user', description: 'Aturan bersama', body: 'GLOBAL_BERSAMA' })];
  const projectA = Array.from({ length: 6 }, (_, i) => mem(`a-${i}`, { type: 'project', description: `Fakta A ${i}`, body: `FAKTA_A_${i} ${STAGE_E_BIG}` }));
  const projectB = [mem('b-0', { type: 'project', description: 'Fakta B', body: 'FAKTA_B_SAJA' })];
  const a = buildStablePrefix({ global, project: projectA, projectId: 'A' });
  const b = buildStablePrefix({ global, project: projectB, projectId: 'B' });
  expect(a.mode).toBe('index');
  expect(b.mode).toBe('full');
  expect(a.text).toContain('projects/A/');
  expect(a.text).toContain('GLOBAL_BERSAMA');
  expect(a.text).not.toContain('FAKTA_B_SAJA');
  expect(b.text).toContain('FAKTA_B_SAJA');
  expect(b.text).toContain('GLOBAL_BERSAMA');
  expect(b.text).not.toContain('FAKTA_A_');
});

test('stage E: pending memories stay out of both modes and index bytes do not depend on input order', () => {
  const pending = mem('calon', { type: 'user', status: 'pending', body: 'RAHASIA_CALON' });
  const memories = [
    pending,
    ...Array.from({ length: 6 }, (_, i) => mem(`r-${i}`, { type: 'reference', description: `Ref ${i}`, body: STAGE_E_BIG })),
  ];
  const first = buildStablePrefix({ global: memories, projectId: 'p1' });
  expect(first.mode).toBe('index');
  expect(first.text).not.toContain('RAHASIA_CALON');
  expect(buildStablePrefix({ global: shuffle(memories, 7), projectId: 'p1' }).text).toBe(first.text);
});

test('global and project indexes share the budget while rules stay intact', () => {
  const facts = Array.from({ length: 10 }, (_, i) =>
    mem(`fact-${i}`, { type: 'reference', body: 'detail '.repeat(100) }));
  const rule = mem('rule', { type: 'feedback', body: 'Selalu pertahankan koreksi pengguna.' });
  const options = { global: [...facts, rule], project: facts, projectId: 'p1', includeAppNote: false };
  const { text } = buildStablePrefix({ ...options, threshold: 150 });
  expect(estimateTokens(text)).toBeLessThanOrEqual(150);
  expect(text).toContain(rule.body);
  expect(text).toContain('projects/p1/');
  const narrow = buildStablePrefix({ ...options, threshold: 1 }).text;
  expect(narrow).toContain(rule.body);
  expect(narrow).not.toContain('fact-');
});

test('truncated descriptions do not duplicate the opening of approved memories', () => {
  const body = 'Gunakan komponen bersama.\nPertahankan aksesibilitas.';
  for (const description of ['Gunakan kompo', 'Gunakan kompo…', 'Gunakan kompo...']) {
    expect(serializeScope([mem('ui', { description, body, origin: 'auto' })], 'Aturan')).toBe(
      'Aturan\n- ui: [Ekstraksi chat disetujui] Gunakan komponen bersama.\n  Pertahankan aksesibilitas.\n');
  }
});

test('APP_NOTE avoids redundant file reads and limits screenshots to final verification or visual issues', () => {
  expect(APP_INSTRUCTION_VERSION).toBeGreaterThanOrEqual(15);
  expect(APP_NOTE).toContain('never re-read files still in context');
  expect(APP_NOTE).toContain('Take screenshots only for final verification or visual issues');
});
