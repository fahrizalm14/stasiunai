import { expect, test } from 'bun:test';
import { createMessagesView } from '../../src/ui/messages.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createStore } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { waitFor, withDOM } from './dom-fixture.js';

const task = {
  id: 'job', kind: 'command', title: 'Perintah', state: 'running', background: true,
  detail: '', textOffset: 6, info: { op: 'command', command: 'bun test' },
};

test('task navigation reveals and focuses a row in a closed group after narration', () => withDOM(root => {
  const view = createMessagesView(root, {});
  const message = {
    id: 'm', role: 'assistant', agent: 'codex', text: 'Awal. Jawaban.', status: 'done',
    steps: [{ ...task, id: 'first', textOffset: 0 }, { ...task, id: 'other' }, task],
  };
  view.render({ loaded: true, messages: [message] });
  const work = root.querySelector('.work-block');
  const [first, second] = work.querySelectorAll('.step-group');
  expect(work.querySelectorAll('.step-item')).toHaveLength(0);
  view.revealMessage('m', task.id);
  expect(work.open).toBe(true);
  expect(first.querySelector('.step-item')).toBeNull();
  expect(second.open).toBe(true);
  const target = second.querySelectorAll('.step-item')[1];
  expect(target.dataset.stepId).toBe(task.id);
  expect(document.activeElement).toBe(target.querySelector('summary'));
  second.open = false;
  view.revealMessage('m', task.id);
  expect(second.open).toBe(true);
  expect(second.querySelectorAll('.step-item')[1]).toBe(target);
  view.revealMessage('m', 'removed');
  expect(document.activeElement).toBe(work.querySelector('summary'));
}));

test('a finished reply keeps the outstanding background step visible until it settles', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Jawaban.', [task]);
  const work = timeline.el.querySelector('.work-block');
  expect(work.dataset.state).toBe('running');
  expect(work.querySelector('.work-block-preview').textContent).toContain('bun test');
  expect(work.querySelector('.work-block-duration').hidden).toBe(true);
  expect(timeline.el.children.at(-1).className).toBe('markdown-host');
  timeline.update('Awal. Jawaban.', [{ ...task, state: 'done' }]);
  expect(work.dataset.state).toBe('done');
  expect(work.querySelector('.work-block-preview').hidden).toBe(true);
  timeline.cleanup();
}));

test('expanded command output retains focus and scroll while new lines arrive and the task finishes', () => withDOM(root => {
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  const detail = Array.from({ length: 42 }, (_, i) => 'baris ' + i).join('\n');
  timeline.update('Awal. Jawaban.', [{ ...task, detail }], true);
  const work = root.querySelector('.work-block');
  work.open = true;
  work.dispatchEvent(new Event('toggle'));
  const row = work.querySelector('.step-item');
  row.open = true;
  row.dispatchEvent(new Event('toggle'));
  row.querySelector('.step-more').dispatchEvent(new Event('click'));
  const output = row.querySelector('.step-command-output-text');
  output.scrollTop = 97;
  const updated = detail + '\nselesai';
  for (const state of ['running', 'done']) {
    timeline.update('Awal. Jawaban.', [{ ...task, detail: updated, state }], state === 'running');
    expect(document.activeElement).toBe(output);
    expect(row.querySelector('.step-more')).toBeNull();
    expect(output.scrollTop).toBe(97);
    expect(output.textContent).toBe(updated);
  }
  timeline.cleanup();
}));

test('a multi-file step opens its file list even without raw CLI output', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const files = [{ path: 'one.js', op: 'create' }, { path: 'two.js', op: 'edit' }];
  timeline.update('Jawaban.', [{ id: 'files', kind: 'file', state: 'done', detail: '', info: { files } }]);
  const row = timeline.revealWork('files');
  expect(row.querySelector('summary').getAttribute('aria-disabled')).toBe('false');
  row.open = true;
  row.dispatchEvent(new Event('toggle'));
  expect(row.querySelector('.step-detail').textContent).toBe('A  one.js\nM  two.js');
  timeline.cleanup();
}));

test('a delayed Git diff updates the open row and the Work Block totals before the turn ends', () => withDOM(async root => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.codex = [{ id: 'test', label: 'Test', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  Object.assign(conv, { activeAgent: 'codex', activeModel: 'test', persisted: true });
  const view = createMessagesView(root, {});
  const finish = Promise.withResolvers();
  const info = { op: 'edit', path: 'file.js' };
  let attach;
  const turns = createChatTurns({
    store, getPlatform: () => ({ kind: 'bridge' }),
    getChats: () => ({
      beginTurn: async () => ({}),
      recordEvent(eventTurn, event, onStepInfo) {
        if (event.type === 'step') attach = onStepInfo;
      },
    }),
    startTurn: async function* () {
      yield { type: 'step', key: 'edit', kind: 'file', title: 'Edit', state: 'done', detail: 'file.js', info };
      await finish.promise;
      yield { type: 'done', status: 'success' };
    },
  });
  const unsubscribe = store.subscribe(update => update ? view.updateMessage(update.message) : view.render(conv));
  try {
    expect(turns.send('Edit file')).toBe(true);
    await waitFor(() => Boolean(root.querySelector('.work-block')), true);
    const message = conv.messages.at(-1);
    view.revealMessage(message.id, message.steps[0].id);
    const row = root.querySelector('.step-item');
    row.open = true;
    row.dispatchEvent(new Event('toggle'));
    expect(row.querySelector('.step-detail').textContent).toBe('file.js');
    attach({ ...info, diff: ['-old', '+new'], added: 1, removed: 1 });
    await Promise.resolve();
    expect(root.querySelector('.step-item')).toBe(row);
    expect(row.querySelectorAll('.step-diff-line')).toHaveLength(2);
    expect(root.querySelector('.work-block-headline').querySelector('.step-stats').textContent).toBe('+1−1');
  } finally {
    finish.resolve();
    await waitFor(() => conv.running, false);
    unsubscribe();
  }
}));
