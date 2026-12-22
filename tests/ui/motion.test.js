import { expect, test } from 'bun:test';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { afterFold, easeHeight, glideColumns } from '../../src/ui/motion.js';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import { withDOM } from './dom-fixture.js';

const allowMotion = { matchMedia: () => ({ matches: true }) };
const tokens = {
  getComputedStyle: () => ({ getPropertyValue: name => (name === '--ease-out' ? 'ease-out' : '240ms') }),
};

/** A box with a settable rect that records its animations. */
function box(rect) {
  const el = document.createElement('div');
  el.rect = rect;
  el.getBoundingClientRect = () => el.rect;
  el.runs = [];
  el.animate = (frames, options) => {
    const run = { frames, options, cancel() { run.cancelled = true; run.oncancel?.(); } };
    el.runs.push(run);
    return run;
  };
  return el;
}

test('a height change eases from the height on screen and can be interrupted', () => withDOM(root => {
  const el = box({ height: 100 });
  root.append(el);
  easeHeight(el, () => { el.rect = { height: 300 }; });
  expect(el.runs[0].frames).toEqual([{ height: '100px' }, { height: '300px' }]);
  expect(el.runs[0].options).toEqual({ duration: 240, easing: 'ease-out' });
  expect(el.className).toContain('is-resizing-height');

  el.rect = { height: 180 };
  easeHeight(el, () => { el.rect = { height: 100 }; });
  expect(el.runs[0].cancelled).toBe(true);
  expect(el.runs[1].frames).toEqual([{ height: '180px' }, { height: '100px' }]);
  expect(el.className).toContain('is-resizing-height');
  el.runs[1].onfinish();
  expect(el.className).not.toContain('is-resizing-height');
}, { ...allowMotion, ...tokens }));

test('reduced motion applies height and column changes at once', () => withDOM(root => {
  const el = box({ height: 100 });
  root.append(el);
  const calls = [];
  easeHeight(el, () => calls.push('height'));
  glideColumns(el, () => calls.push('columns'));
  easeHeight(null, () => calls.push('missing'));
  expect(calls).toEqual(['height', 'columns', 'missing']);
  expect(el.runs).toEqual([]);
  expect(el.dataset.motion).toBeUndefined();
}, { matchMedia: () => ({ matches: false }), ...tokens }));

test('a closing step keeps its detail while the fold shrinks and drops it afterwards', () => withDOM(async () => {
  const timeline = createMessageTimeline();
  timeline.update('Selesai.', [{ id: 'a', kind: 'file', title: 'Baca', detail: 'isi', state: 'done', textOffset: 0 }]);
  const row = timeline.revealWork('a');
  const toggle = open => { row.open = open; row.dispatchEvent(new Event('toggle')); };
  toggle(true);
  toggle(false);
  expect(row.querySelector('.step-detail').textContent).toBe('isi');
  // Opened again before the fold ended: the detail stays.
  toggle(true);
  await Bun.sleep(80);
  expect(row.querySelector('.step-detail').textContent).toBe('isi');
  toggle(false);
  await Bun.sleep(80);
  expect(row.querySelector('.step-detail')).toBeNull();
  const calls = [];
  globalThis.CSS = undefined;
  afterFold(() => calls.push('at once'));
  expect(calls).toEqual(['at once']);
  timeline.cleanup();
}, { ...allowMotion, CSS: { supports: () => true },
  getComputedStyle: () => ({ getPropertyValue: () => '10ms' }) }));

test('text glides down when the Work Block first appears above it', () => withDOM(root => {
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  timeline.update('Saya cek dulu.', [], true);
  timeline.el.children[0].getBoundingClientRect = () => ({ top: 10 });
  const runs = [];
  const create = document.createElement;
  document.createElement = tag => Object.assign(create(tag), {
    getBoundingClientRect: () => ({ top: 64 }),
    animate: frames => { runs.push(frames); return { cancel() {} }; },
  });
  const step = { id: 'a', kind: 'command', title: 'a', detail: 'x', state: 'running', textOffset: 14 };
  timeline.update('Saya cek dulu.', [step], true);
  document.createElement = create;
  expect(timeline.el.children[0].className).toContain('work-block');
  expect(runs).toEqual([[{ transform: 'translateY(-54px)' }, { transform: 'none' }]]);
  timeline.cleanup();
}, { ...allowMotion, ...tokens }));

test('text glides up from its old place when an older narration folds into the block', () => withDOM(root => {
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  const step = (id, textOffset) => ({ id, kind: 'command', title: id, detail: 'x', state: 'done', textOffset });
  timeline.update('Satu. Dua. ', [step('a', 6)], true);
  const [, first, second] = timeline.el.children;
  second.getBoundingClientRect = () => ({ top: 90 });
  const runs = [];
  const create = document.createElement;
  document.createElement = tag => Object.assign(create(tag), {
    getBoundingClientRect: () => ({ top: 40 }),
    animate: frames => { runs.push(frames); return { cancel() {} }; },
  });
  timeline.update('Satu. Dua. ', [step('a', 6), step('b', 11)], true);
  document.createElement = create;
  expect(timeline.el.querySelector('.work-block-body').contains(first)).toBe(true);
  expect(runs).toEqual([[{ transform: 'translateY(50px)' }, { transform: 'none' }]]);
  timeline.cleanup();
}, { ...allowMotion, ...tokens }));

test('recorded turns of all three agents keep every step row openable at once, live and from history', async () => {
  for (const agent of ['claude', 'codex', 'agy']) {
    const { parseLine } = await import(`../../src/core/agents/${agent}.js`);
    const source = await Bun.file(new URL(`../../docs/reference/cli-samples/${agent}-edit.jsonl`, import.meta.url)).text();
    const steps = [];
    let text = '';
    let answerOffset;
    const state = {};
    await withDOM(() => {
      const live = createMessageTimeline();
      let opened;
      for (const event of source.split('\n').filter(Boolean).flatMap(line => parseLine(line, state))) {
        if (event.type === 'text') {
          text += event.delta ?? '';
          answerOffset ??= event.answerOffset;
        } else if (event.type === 'step') recordAgentStep(steps, event, text.length, () => `s${steps.length}`);
        else continue;
        live.update(text, [...steps], true, answerOffset);
        const first = steps.find(item => item.kind !== 'thinking');
        if (first) opened ??= live.revealWork(first.id);
      }
      live.update(text, steps, false, answerOffset);
      const history = createMessageTimeline();
      history.update(text, steps, false, answerOffset);
      history.revealWork(steps.find(item => item.kind !== 'thinking').id);
      const ids = [];
      for (const view of [live, history]) {
        for (const group of view.el.querySelectorAll('.step-group')) {
          group.open = true;
          group.dispatchEvent(new Event('toggle'));
        }
        const rows = view.el.querySelectorAll('.step-item')
          .filter(row => row.querySelector('summary').getAttribute('aria-disabled') === 'false');
        expect(rows.length).toBeGreaterThan(1);
        for (const row of rows) {
          row.open = true;
          row.dispatchEvent(new Event('toggle'));
        }
        expect(rows.every(row => row.open)).toBe(true);
        ids.push(rows.map(row => row.dataset.stepId));
        expect(view.el.children.at(-1).className).toBe('markdown-host');
      }
      expect(ids[0]).toEqual(ids[1]);
      expect(live.el.querySelectorAll('.step-item')).toContain(opened);
      live.cleanup();
      history.cleanup();
    });
  }
});
