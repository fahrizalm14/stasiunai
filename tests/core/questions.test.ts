import { expect, test } from 'bun:test';
import { answerPrompt, parseQuestionBody, pendingQuestionRanges, questionRanges, readQuestion } from '../../src/core/questions.js';
import { classifyPermissionBlock, reachedByOtherStep } from '../../src/core/permission-block.js';
import { must } from '../platform/mock.js';

const F = '`'.repeat(3);

test('hides an unclosed question fence while streaming, but not a closed one', () => {
  const open = `Sebentar.\n${F}stasiunai-question\nPertanyaan: Pakai warna apa?\n- Merah`;
  expect(pendingQuestionRanges(open)).toEqual([[open.indexOf(F), open.length]]);
  const closed = `${open}\n${F}\n`;
  expect(pendingQuestionRanges(closed)).toEqual([]);
  expect(pendingQuestionRanges('Tidak ada blok pertanyaan.')).toEqual([]);
});

test('hides a partially streamed opening fence line', () => {
  const partial = `Sebentar.\n${F}stasiunai-qu`;
  expect(pendingQuestionRanges(partial)).toEqual([[partial.indexOf(F), partial.length]]);
  expect(pendingQuestionRanges(`Sebentar.\n${F}`)).toEqual([]);
  expect(pendingQuestionRanges(`Pakai \`kode\` ini`)).toEqual([]);
  const second = `${F}stasiunai-question\nA?\n- Ya\n${F}\nLanjut.\n${F}stasiunai-ques`;
  expect(pendingQuestionRanges(second)).toEqual([[second.lastIndexOf(F), second.length]]);
});

test('reads a valid end-of-turn question and keeps invalid blocks as text', () => {
  const text = `Saya perlu tahu satu hal.\n${F}stasiunai-question\nPertanyaan: Pakai warna apa?\n- Merah\n- Biru\n${F}\n`;
  const question = must(readQuestion(text), 'question');
  expect(question).toMatchObject({ prompt: 'Pakai warna apa?', options: ['Merah', 'Biru'] });
  expect(text.slice(...question.range).startsWith(F)).toBe(true);
  expect(questionRanges(text)).toEqual([question.range]);

  // A trailing plan block or a short closing sentence is allowed; long prose means the agent kept going.
  expect(readQuestion(`${text}${F}stasiunai-plan\n- [x] Selesai\n${F}`)).not.toBeNull();
  expect(readQuestion(`${text}Tunggu jawabanmu ya.`)).not.toBeNull();
  expect(readQuestion(`${text}${'Lanjut bekerja. '.repeat(30)}`)).toBeNull();
  expect(readQuestion(`${text}Lanjut ${F}kode${F} di sini`)).toBeNull();
  // Options before the question, duplicates, or no question are invalid and stay visible as code.
  expect(parseQuestionBody('- A\nPertanyaan?')).toBeNull();
  expect(parseQuestionBody('Pilih?\n- A\n- A')).toBeNull();
  expect(parseQuestionBody('- A')).toBeNull();
  expect(readQuestion(`${F}stasiunai-question\n- A\n${F}`)).toBeNull();
  // A wordy option (over 200 chars) still parses instead of leaking the block as raw code.
  const wordy = 'Perjelas instruksi: ' + 'kirim blok izin saat pengguna menanyakan server MCP. '.repeat(4);
  expect(parseQuestionBody(`Mau diperbaiki dengan cara apa?\n- ${wordy}\n- Biarkan`)).toMatchObject({ options: [wordy.trim(), 'Biarkan'] });
  expect(parseQuestionBody(`Pilih?\n- ${'x'.repeat(501)}`)).toBeNull();
  expect(parseQuestionBody('Isian bebas saja?')).toEqual({ prompt: 'Isian bebas saja?', options: [] });
  expect(parseQuestionBody('Pilih?\n1. Satu\n2. Dua')).toEqual({ prompt: 'Pilih?', options: ['Satu', 'Dua'] });
  expect(parseQuestionBody('Fitur apa?\nMode: multi\n- Login\n- Dark mode')).toEqual({ prompt: 'Fitur apa?', options: ['Login', 'Dark mode'], multi: true });
  expect(parseQuestionBody('Tema?\n- Gelap\n- Terang\n---\nFitur?\nMode: multi\n- Chat\n- Export')).toMatchObject({
    prompt: 'Tema?',
    options: ['Gelap', 'Terang'],
    items: [
      { prompt: 'Tema?', options: ['Gelap', 'Terang'] },
      { prompt: 'Fitur?', options: ['Chat', 'Export'], multi: true },
    ],
  });
  expect(parseQuestionBody(
    '1. Pertanyaan tambahan berlaku untuk siapa?\n- A. Semua peserta.\n- B. Kategori tertentu.\n---\n2. Siapa yang mengisi?\n- A. Setiap peserta.\n- B. Pendaftar.'
  )).toMatchObject({
    prompt: 'Pertanyaan tambahan berlaku untuk siapa?',
    options: ['A. Semua peserta.', 'B. Kategori tertentu.'],
    items: [
      { prompt: 'Pertanyaan tambahan berlaku untuk siapa?', options: ['A. Semua peserta.', 'B. Kategori tertentu.'] },
      { prompt: 'Siapa yang mengisi?', options: ['A. Setiap peserta.', 'B. Pendaftar.'] },
    ],
  });
  expect(answerPrompt('Warna?', 'Biru')).toContain('Biru');
});

test('classifies refusals by effective permission instead of log text', () => {
  const denial = [{ tool: 'Write', path: '/p/a.md', write: true }];
  expect(classifyPermissionBlock({ agent: 'codex', permission: 'read-only', denials: denial, status: 'done', cwd: '/p', platformKind: 'desktop', accessState: 'granted' }))
    .toMatchObject({ state: 'blocked', source: 'preset', actions: ['change-permission'], suggestedPermission: 'edit', folder: '/p' });
  expect(classifyPermissionBlock({ agent: 'codex', permission: 'read-only', denials: denial, status: 'done', platformKind: 'desktop', accessState: 'denied' }))
    .toMatchObject({ source: 'desktop', actions: ['manage-desktop'] });
  expect(classifyPermissionBlock({ agent: 'claude', permission: 'edit', denials: denial, status: 'done', platformKind: 'desktop' }))
    .toMatchObject({ source: 'host', actions: [] });
  expect(classifyPermissionBlock({ agent: 'claude', permission: 'edit', denials: denial, status: 'done', platformKind: 'bridge' })?.actions).toEqual([]);
  expect(classifyPermissionBlock({ agent: 'claude', permission: 'edit', denials: [], status: 'done' })).toBeNull();
  expect(classifyPermissionBlock({ agent: 'claude', permission: 'edit', denials: denial, status: 'stopped' })).toBeNull();

  const wroteAnyway = [{ kind: 'file', state: 'done', info: { op: 'create', path: '/p/a.md' } }];
  expect(reachedByOtherStep(denial, wroteAnyway)).toBe(true);
  expect(classifyPermissionBlock({ agent: 'agy', permission: 'edit', denials: denial, steps: wroteAnyway, status: 'done' })?.state).toBe('noted');
  expect(reachedByOtherStep([{ tool: 'Bash', write: false }], wroteAnyway)).toBe(false);

  const bashDenial = [{ tool: 'Bash', write: false }];
  // Auto cannot be escalated further, so a refused command gets no permission button.
  const autoBlock = classifyPermissionBlock({ agent: 'agy', permission: 'edit', denials: bashDenial, status: 'done', cwd: '/p', platformKind: 'bridge' });
  expect(autoBlock).toMatchObject({ state: 'blocked', source: 'preset', actions: [] });
  expect(autoBlock).not.toHaveProperty('suggestedPermission');
  // Plan escalates to Auto when the app can grant it.
  const planBlock = classifyPermissionBlock({ agent: 'agy', permission: 'read-only', denials: [{ tool: 'Edit', write: true, path: '/p/a.js' }], status: 'done', cwd: '/p', platformKind: 'bridge' });
  expect(planBlock).toMatchObject({ state: 'blocked', source: 'preset', actions: ['change-permission'], suggestedPermission: 'edit', folder: '/p' });
  expect(classifyPermissionBlock({ agent: 'codex', permission: 'read-only', denials: denial, status: 'done', cwd: '/p', platformKind: 'tauri', accessState: 'granted' }))
    .toMatchObject({ source: 'preset', actions: ['change-permission'], suggestedPermission: 'edit', folder: '/p' });
});

test('the Claude removal guard is not reported as an Auto preset refusal', () => {
  const denials = [{ tool: 'Bash', write: false, key: 'k1' }];
  const steps = [{ key: 'k1', state: 'error', detail: "... so it can't rule out a dangerous removal. This requires explicit approval." }];
  const input = { agent: 'claude', permission: 'edit', denials, steps, platformKind: 'bridge' };
  const done = must(classifyPermissionBlock({ ...input, status: 'done' }), 'done block');
  expect(done).toMatchObject({ state: 'noted', source: 'host', actions: [] });
  expect(done.message).toContain('Pengaman Claude Code');
  expect(classifyPermissionBlock({ ...input, status: 'error' })).toMatchObject({ state: 'blocked', actions: [] });
  expect(classifyPermissionBlock({ ...input, steps: [], status: 'done' })?.source).toBe('preset');
});

test('a tool the user refused in the approval dialog shows no block card', () => {
  expect(classifyPermissionBlock({
    agent: 'claude', permission: 'edit', status: 'done', denials: [{ tool: 'Bash', write: false, key: 'k' }],
    steps: [{ key: 'k', kind: 'command', state: 'error', detail: 'Ditolak dari StasiunAI.' }],
  })).toBeNull();
});
