import { expect, test } from 'bun:test';
import type { createConversationService } from '../../src/core/conversations.js';
import type { AgentEvent, StepInfo } from '../../src/core/types.js';
import type { MessageNodeHandlers } from '../../src/ui/message-node.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createMessagesView } from '../../src/ui/messages.js';
import { createStore, type AgentStep } from '../../src/ui/state.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { childElements, requireAll, requireElement, waitFor, withDOM, type TestElement } from './dom-fixture.js';
import { makePartialPlatform } from './editor-platform-fixture.js';
import { agentStep, conversationFixture, partial } from './partial-fixtures.js';

type ChatService = ReturnType<typeof createConversationService>;

const task: AgentStep = {
  id: 'job', kind: 'command', title: 'Perintah', state: 'running', background: true,
  detail: '', textOffset: 6, info: { op: 'command', command: 'bun test' },
};

test('task navigation reveals and focuses a row in a closed group after narration', () => withDOM(root => {
  const view = createMessagesView(root, partial<MessageNodeHandlers>({}));
  const message = {
    id: 'm', role: 'assistant' as const, agent: 'codex' as const, text: 'Awal. Jawaban.', status: 'done' as const,
    steps: [{ ...task, id: 'first', textOffset: 0 }, { ...task, id: 'other' }, task],
  };
  view.render(conversationFixture({ loaded: true, messages: [message] }));
  const work = requireElement(root, '.work-block');
  const [first, second] = requireAll(work, '.step-group');
  expect(work.querySelectorAll('.step-item')).toHaveLength(0);
  view.revealMessage('m', task.id);
  expect(work.open).toBe(true);
  expect(first.querySelector('.step-item')).toBeNull();
  expect(second.open).toBe(true);
  const target = requireAll(second, '.step-item')[1];
  expect(target.dataset.stepId).toBe(task.id);
  expect(document.activeElement).toBe(requireElement(target, 'summary'));
  second.open = false;
  view.revealMessage('m', task.id);
  expect(second.open).toBe(true);
  expect(requireAll(second, '.step-item')[1]).toBe(target);
  view.revealMessage('m', 'removed');
  expect(document.activeElement).toBe(requireElement(work, 'summary'));
}));

test('a finished reply keeps the outstanding background step visible until it settles', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Jawaban.', [task]);
  const work = requireElement(timeline.el, '.work-block');
  expect(work.dataset.state).toBe('running');
  expect(requireElement(work, '.work-block-preview').textContent).toContain('bun test');
  expect(requireElement(work, '.work-block-duration').hidden).toBe(true);
  expect(childElements(timeline.el).at(-1)?.className).toBe('markdown-host');
  timeline.update('Awal. Jawaban.', [{ ...task, state: 'done' }]);
  expect(work.dataset.state).toBe('done');
  expect(requireElement(work, '.work-block-preview').hidden).toBe(true);
  timeline.cleanup();
}));

test('expanded command output retains focus and scroll while new lines arrive and the task finishes', () => withDOM(root => {
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  const detail = Array.from({ length: 42 }, (_, i) => 'baris ' + i).join('\n');
  timeline.update('Awal. Jawaban.', [{ ...task, detail }], true);
  const work = requireElement(root, '.work-block');
  work.open = true;
  work.dispatchEvent(new Event('toggle'));
  const row = requireElement(work, '.step-item');
  row.open = true;
  row.dispatchEvent(new Event('toggle'));
  requireElement(row, '.step-more').dispatchEvent(new Event('click'));
  const output = requireElement(row, '.step-command-output-text');
  output.scrollTop = 97;
  const updated = detail + '\nselesai';
  for (const state of ['running', 'done'] as const) {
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
  const files = [{ path: 'one.js', op: 'create' as const }, { path: 'two.js', op: 'edit' as const }];
  timeline.update('Jawaban.', [agentStep({ id: 'files', kind: 'file', state: 'done', detail: '', info: partial<StepInfo>({ files }) })]);
  const row = timeline.revealWork('files') as TestElement | null;
  if (!row) throw new Error('Expected step row for files');
  expect(requireElement(row, 'summary').getAttribute('aria-disabled')).toBe('false');
  row.open = true;
  row.dispatchEvent(new Event('toggle'));
  expect(requireElement(row, '.step-detail').textContent).toBe('A  one.js\nM  two.js');
  timeline.cleanup();
}));

test('a delayed Git diff updates the open row and the Work Block totals before the turn ends', () => withDOM(async root => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  store.state.modelsByAgent.codex = [{ id: 'test', label: 'Test', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  Object.assign(conv, { activeAgent: 'codex', activeModel: 'test', persisted: true });
  const view = createMessagesView(root, partial<MessageNodeHandlers>({}));
  const finish = Promise.withResolvers<void>();
  const info: StepInfo = { op: 'edit', path: 'file.js' };
  let attach: ((info: StepInfo) => void) | undefined;
  const turns = createChatTurns({
    store,
    getPlatform: () => makePartialPlatform({ kind: 'bridge' }),
    getChats: () => partial<ChatService>({
      beginTurn: async () => partial<Awaited<ReturnType<ChatService['beginTurn']>>>({}),
      async recordEvent(_eventTurn, event, onStepInfo) {
        if (event.type === 'step') attach = onStepInfo;
      },
    }),
    startTurn: async function* (): AsyncGenerator<AgentEvent> {
      yield { type: 'step', key: 'edit', kind: 'file', title: 'Edit', state: 'done', detail: 'file.js', info };
      await finish.promise;
      yield { type: 'done', status: 'success' };
    },
  });
  const unsubscribe = store.subscribe(update => {
    if (!update) view.render(conv);
    else if (update.message) view.updateMessage(update.message);
  });
  try {
    expect(turns.send('Edit file')).toBe(true);
    await waitFor(() => Boolean(root.querySelector('.work-block')), true);
    const message = conv.messages.at(-1);
    const firstStep = message?.steps?.[0];
    if (!message || !firstStep) throw new Error('Expected assistant message with step');
    view.revealMessage(message.id, firstStep.id);
    const row = requireElement(root, '.step-item');
    row.open = true;
    row.dispatchEvent(new Event('toggle'));
    expect(requireElement(row, '.step-detail').textContent).toBe('file.js');
    attach?.({ ...info, diff: ['-old', '+new'], added: 1, removed: 1 });
    await Promise.resolve();
    expect(root.querySelector('.step-item')).toBe(row);
    expect(row.querySelectorAll('.step-diff-line')).toHaveLength(2);
    expect(requireElement(requireElement(root, '.work-block-headline'), '.step-stats').textContent).toBe('+1−1');
  } finally {
    finish.resolve();
    await waitFor(() => conv.running, false);
    unsubscribe();
  }
}));
