import { expect, test } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createStore } from '../../src/ui/state.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { waitFor, withDOM } from './dom-fixture.js';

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

test('while live the work block shows the running step', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const running = [...steps, { id: 'c', kind: 'command', title: 'Build', detail: '', state: 'running', textOffset: 20,
    info: { op: 'command', command: 'bun run build' } }];
  timeline.update('Awal. Lagi. Sedang.', running, true);
  const work = timeline.el.querySelector('.work-block');
  expect(work.dataset.state).toBe('running');
  expect(work.querySelector('.work-block-preview').textContent).toBe('bun run build');
}));

test('updating a checklist keeps the current row and its status in place', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const todos = [{ text: 'Tinjau', status: 'pending' }, { text: 'Uji', status: 'in_progress' }];
  const plan = { id: 'plan', kind: 'plan', title: 'Rencana', state: 'done', info: { op: 'todo', todos } };
  const currentRow = () => timeline.el.querySelectorAll('.todo-item')[1];
  timeline.update('', [plan], true);
  const row = currentRow();
  const mark = row.querySelector('.todo-mark');
  expect(row.dataset.status).toBe('in_progress');
  expect(timeline.el.querySelector('.todo-card').dataset.live).toBe('true');
  timeline.update('', [{ ...plan, info: { ...plan.info, todos: [{ ...todos[0], status: 'completed' }, todos[1]] } }], true);
  expect(currentRow()).toBe(row);
  expect(row.querySelector('.todo-mark')).toBe(mark);
  expect(timeline.el.querySelector('.todo-card-title').textContent).toBe('Rencana · 1/2 selesai');
  timeline.update('Hasil uji.', [plan], false);
  expect(currentRow()).toBe(row);
  expect(timeline.el.querySelector('.todo-card').dataset.live).toBe('false');
}));

test('rapid answer chunks coalesce and the final Markdown is rendered immediately', () => withDOM(async () => {
  const timeline = createMessageTimeline();
  timeline.update('Awal', [], true);
  const answer = timeline.el.querySelector('.markdown-host');
  expect(renderedMarkdown(answer)).toBe('Awal');
  timeline.update('Awal balasan', [], true);
  timeline.update('Awal balasan berikutnya', [], true);
  expect(renderedMarkdown(answer)).toBe('Awal');
  await waitFor(() => renderedMarkdown(answer), 'Awal balasan berikutnya');
  timeline.update('Awal balasan berikutnya dan', [], true);
  timeline.update('Awal balasan berikutnya dan akhir', [], false);
  expect(renderedMarkdown(answer)).toBe('Awal balasan berikutnya dan akhir');
  timeline.cleanup();
}));

test('a single step group opens directly inside the work block', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Akhir.', steps.slice(0, 1), false);
  expect(timeline.el.children.map(el => el.className)).toEqual(['work-block', 'markdown-host']);
  const work = timeline.el.querySelector('.work-block');
  const group = work.querySelector('.step-group');
  expect(group.querySelector('summary').hidden).toBe(true);
  expect(group.querySelector('.step-item')).toBeNull();
  work.open = true;
  work.dispatchEvent(new Event('toggle'));
  expect(group.querySelectorAll('.step-item')).toHaveLength(1);
}));

const renderedMarkdown = host => host.shadowRoot.querySelector('.plain-fallback').textContent;

test('a late artifact and a fallback plan leave the final answer outside the work block', () => withDOM(() => {
  const narration = 'Saya baca file.\n';
  const answer = 'Jawaban akhir.';
  const plan = '\n\n```stasiunai-plan\n- [x] Baca file\n```';
  const text = narration + answer + plan;
  const timeline = createMessageTimeline();
  timeline.update(text, [
    { id: 'read', kind: 'file', title: 'Baca', detail: 'file.md', state: 'done', textOffset: narration.length },
    { id: 'plan', kind: 'plan', title: 'Rencana', state: 'done', textOffset: text.length,
      info: { op: 'todo', fallback: true, todos: [{ text: 'Baca file', status: 'completed' }] } },
    { id: 'output', kind: 'file', title: 'Artefak dihasilkan', detail: '/repo/hasil.md', state: 'done',
      output: true, textOffset: text.length },
  ]);
  expect(timeline.el.children.map(el => el.className)).toEqual(['work-block', 'todo-card', 'markdown-host']);
  expect(renderedMarkdown(timeline.el.children[2]).trim()).toBe(answer);
  expect(renderedMarkdown(timeline.el.children[0].querySelector('.markdown-host')).trim()).toBe(narration.trim());
}));

test('the explicit final boundary separates trailing narration from the answer', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const intro = 'Saya baca file.\n';
  const progress = 'Saya sudah memeriksanya.\n';
  timeline.update(intro + progress + 'Jawabannya.', [
    { id: 'read', kind: 'command', title: 'Baca', detail: 'isi file', state: 'done', textOffset: intro.length },
  ], false, intro.length + progress.length);
  const [work, answer] = timeline.el.children;
  expect(work.querySelectorAll('.markdown-host').map(renderedMarkdown).join('')).toContain(progress);
  expect(renderedMarkdown(answer)).toBe('Jawabannya.');
}));

for (const [agent, model, rowKind] of [
  ['claude', 'sonnet', 'file'],
  ['codex', 'gpt-6.2-sol', 'command'],
  ['agy', 'gemini-4-neon-medium', 'file'],
]) {
  test(`${agent} updates one work block during streaming and opens history with the answer visible`, () => withDOM(async root => {
    const platform = createFakePlatform({
      scenario: 'edit',
      loadSample: async name => ({
        stdout: await Bun.file(new URL(`../../docs/reference/cli-samples/${name}.jsonl`, import.meta.url)).text(),
      }),
    });
    const store = createStore();
    store.state.platformMode = 'fake';
    store.state.modelsByAgent[agent] = [{ id: model, label: model, efforts: ['medium'] }];
    const conv = store.getActiveConversation();
    Object.assign(conv, { activeAgent: agent, activeModel: model });
    const idle = Promise.withResolvers();
    const turns = createChatTurns({
      store, getPlatform: () => platform, onTurnSettled: () => idle.resolve(),
    });
    let liveView;
    const liveBlocks = new Set();
    const previews = new Set();
    const stopWatching = store.subscribe(update => {
      if (update?.message.status !== 'streaming') return;
      liveView ??= createMessageNode(update.message, {});
      liveView.update(update.message);
      const block = liveView.el.querySelector('.work-block');
      if (block?.dataset.state === 'running') {
        liveBlocks.add(block);
        previews.add(block.querySelector('.work-block-preview').textContent);
      }
    });
    expect(turns.send('Edit file uji')).toBe(true);
    await idle.promise;
    stopWatching();
    liveView?.cleanup();
    expect(liveBlocks.size).toBe(1);
    expect([...previews].some(Boolean)).toBe(true);
    const message = conv.messages.at(-1);
    expect(message.status).toBe('done');
    expect(message.steps.some(step => step.kind === rowKind)).toBe(true);

    const view = createMessageNode(mapStoredMessage(JSON.parse(JSON.stringify(message))), {});
    root.append(view.el);
    const timeline = view.el.querySelector('.message-timeline');
    expect(timeline.querySelectorAll('.work-block')).toHaveLength(1);
    expect(timeline.children[0].open).toBeFalsy();
    const lastWorkOffset = message.steps.filter(step => step.kind === rowKind).at(-1).textOffset;
    const expectedAnswer = message.text.slice(message.answerOffset ?? lastWorkOffset).trim();
    expect(expectedAnswer.length).toBeGreaterThan(5);
    expect(renderedMarkdown(timeline.children.at(-1)).trim()).toBe(expectedAnswer);
  }));
}
