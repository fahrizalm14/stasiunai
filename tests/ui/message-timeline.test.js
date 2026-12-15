import { expect, test } from 'bun:test';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { withDOM } from './dom-fixture.js';

const steps = [
  { id: 'a', kind: 'command', title: 'Perintah', detail: 'ok', state: 'done', textOffset: 6,
    info: { op: 'command', command: `cd /repo; ${'x'.repeat(120)}\necho two` } },
  { id: 'think', kind: 'thinking', title: 'Penalaran', detail: '', state: 'done', textOffset: 6 },
  { id: 'tool', kind: 'tool', title: 'Aktivitas agen', detail: '', state: 'done', textOffset: 6 },
  { id: 'b', kind: 'command', title: 'Tes', detail: '5 pass', state: 'done', textOffset: 13,
    info: { op: 'command', command: 'bun test' } },
];

test('narration-split steps fold into one closed work block; the answer stays outside', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Lagi. Jawaban akhir.', steps, false);
  expect(timeline.el.children.map(el => el.className)).toEqual(['work-block', 'markdown-host']);
  const work = timeline.el.querySelector('.work-block');
  expect(work.open).toBeFalsy();
  expect(work.dataset.state).toBe('done');
  expect(work.querySelector('.work-block-label').textContent).toBe('Menjalankan 1 perintah, 5 pengujian lulus');
  expect(work.querySelector('.work-block-preview').hidden).toBe(true);
}));

test('empty reasoning and unnamed tool rows are not rendered; long commands get a one-line title', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Lagi. Jawaban akhir.', steps, false);
  const group = timeline.el.querySelector('.step-group');
  group.open = true;
  group.dispatchEvent(new Event('toggle'));
  const titles = group.querySelectorAll('.step-title').map(el => el.textContent);
  expect(titles).toHaveLength(1);
  expect(titles[0].length).toBe(80);
  expect(titles[0].endsWith('…')).toBe(true);
  expect(titles[0]).not.toContain('echo two');
}));

test('while live the work block shows a spinner and the running step', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const running = [...steps, { id: 'c', kind: 'command', title: 'Build', detail: '', state: 'running', textOffset: 20,
    info: { op: 'command', command: 'bun run build' } }];
  timeline.update('Awal. Lagi. Sedang.', running, true);
  const work = timeline.el.querySelector('.work-block');
  expect(work.dataset.state).toBe('running');
  expect(work.querySelector('.work-block-preview').textContent).toBe('bun run build');
}));

test('a single step group stays as is, without a work block', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Akhir.', steps.slice(0, 1), false);
  expect(timeline.el.children.map(el => el.className)).toEqual(['markdown-host', 'step-group', 'markdown-host']);
}));
