import { expect, test } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createStore } from '../../src/ui/state.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import type { StreamState } from '../../src/core/agents/stream-state.js';
import type { AgentEvent, AgentId, RecordedStep, StepEvent, StepInfo } from '../../src/core/types.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import * as agy from '../../src/core/agents/agy.js';
import type { MessageNodeHandlers, MessageNodeRecord } from '../../src/ui/message-node.js';
import type { AgentStep } from '../../src/ui/state.js';
import { childElements, requireAll, requireElement, requireLast, waitFor, withDOM, type TestElement } from './dom-fixture.js';
import { agentStep, chatMessage, storedRow } from './partial-fixtures.js';

const handlers: MessageNodeHandlers = { onRetry: () => {} };

const steps: AgentStep[] = [
  { id: 'a', kind: 'command', title: 'Perintah', detail: 'ok', state: 'done', textOffset: 6,
    info: { op: 'command', command: `cd /repo; ${'x'.repeat(120)}\necho two` } },
  { id: 'think', kind: 'thinking', title: 'Penalaran', detail: '', state: 'done', textOffset: 6 },
  { id: 'tool', kind: 'tool', title: 'Aktivitas agen', detail: '', state: 'done', textOffset: 6 },
  { id: 'b', kind: 'command', title: 'Tes', detail: '5 pass', state: 'done', textOffset: 13,
    info: { op: 'command', command: 'bun test' } },
];

type Adapter = { parseLine(line: string, state: StreamState): AgentEvent[] };
type PlanCase = {
  agent: AgentId;
  adapter: Adapter;
  planRecord: (stage: 'started' | 'completed', slot: number, text: string) => object;
  checklistRecord: (text: string) => object;
};

for (const [agent, adapter] of Object.entries({ claude, codex, agy }) as [AgentId, Adapter][]) {
  test(`${agent} background capture renders a stable work-block row and survives history mapping`, async () => {
    const records = (await Bun.file(new URL(`../../docs/reference/cli-samples/${agent}-background.jsonl`, import.meta.url)).text())
      .trim().split('\n');
    const parser: StreamState = {};
    const parsed: AgentEvent[] = records.flatMap(line => {
      const events = adapter.parseLine(line, parser);
      if (events.some(event => event.type === 'done')) parser.backgroundOnly = true;
      return events;
    });
    if (agent === 'claude') {
      const answers = parsed.filter((event): event is Extract<AgentEvent, { type: 'text' }> => event.type === 'text')
        .map(event => event.delta).join('');
      expect(answers).toContain('MAIN-READY');
      // Claude may continue the reply when a finished background task reports back.
      expect(answers).toContain('Both tasks are now done');
      expect(answers.startsWith('7 + 8')).toBe(false);
    }
    const events = parsed.filter((event): event is StepEvent => event.type === 'step' && Boolean(event.background));
    const start = events.find(event => event.state === 'running');
    expect(start?.key).toBeTruthy();
    if (!start?.key) throw new Error('Expected running background step with key');
    let end: StepEvent | undefined = events.find(event => event.key === start.key && event.state === 'done');
    if (agent === 'codex') {
      const command = events.find(event => event.kind === 'command' && event.state === 'running');
      expect(command?.title).toContain('sleep 6');
      if (!command?.key) throw new Error('Expected running background command step with key');
      expect(events.some(event => event.key === command.key && event.state === 'done')).toBe(true);
      // This CLI build omits wait results. Feed an explicit agents_states result to test the
      // supported structured status without claiming the recorder observed it.
      const receiver = start.key.slice('subagent:'.length);
      const waitEvent = adapter.parseLine(JSON.stringify({ type: 'item.completed', item: {
        type: 'collab_tool_call', tool: 'wait', id: 'wait-result',
        agents_states: { [receiver]: { status: 'completed', message: 'Hasil subagen' } },
      } }), parser)[0];
      end = waitEvent?.type === 'step' ? waitEvent : undefined;
    }
    expect(end).toMatchObject({ key: start.key, state: 'done', background: true });
    if (!end) throw new Error('Expected finished background step');
    const finished = end;

    await withDOM(root => {
      const steps: RecordedStep[] = [];
      const message = chatMessage({ id: 'turn', role: 'assistant', agent, text: 'Jawaban utama', status: 'streaming', steps, answerOffset: 0 });
      recordAgentStep(steps, start, 0, () => 'same-step');
      const record = createMessageNode(message, handlers);
      root.append(record.el);
      const work = requireElement(root, '.work-block');
      work.open = true;
      work.dispatchEvent(new Event('toggle'));
      const row = requireElement(work, '.step-item');
      expect(requireElement(row, '.step-background').textContent).toBe('Latar belakang');
      expect(row.dataset.state).toBe('running');
      recordAgentStep(steps, finished, 0, () => 'unexpected');
      record.update({ ...message, status: 'done' });
      expect(requireElement(work, '.step-item')).toBe(row);
      expect(row.dataset.state).toBe('done');
      const reopened = mapStoredMessage(storedRow({ ...JSON.parse(JSON.stringify(message)), status: 'done' }));
      expect(reopened.steps?.[0]).toMatchObject({ id: 'same-step', background: true, state: 'done' });
      const history = createMessageNode(reopened, handlers);
      const reopenedWork = requireElement(history.el, '.work-block');
      reopenedWork.open = true;
      reopenedWork.dispatchEvent(new Event('toggle'));
      expect(requireElement(reopenedWork, '.step-background').hidden).toBe(false);
      expect(requireLast(childElements(requireElement(history.el, '.message-timeline')), 'last timeline child').className).toBe('markdown-host');
      record.cleanup?.();
      history.cleanup?.();
    });
  });
}

const planCases: PlanCase[] = [
  {
    agent: 'codex',
    adapter: codex,
    planRecord: (stage, slot, text) => ({
      type: `item.${stage}`, item: { type: 'plan', id: slot === 0 ? 'plan-a' : 'plan-b', text },
    }),
    checklistRecord: (text) => ({
      type: 'item.completed', item: { type: 'todo_list', id: 'todo-1', items: [{ text, completed: false }] },
    }),
  },
  {
    agent: 'agy',
    adapter: agy,
    planRecord: (stage, slot, text) => ({
      event: 'step_update',
      step_update: {
        step_index: slot === 0 ? 11 : 12, step_type: 'plan', state: stage === 'started' ? 'ACTIVE' : 'DONE', text,
      },
    }),
    checklistRecord: (text) => ({
      event: 'step_update',
      step_update: {
        step_type: 'tool_call', tool_name: 'plan', step_index: 13, state: 'ACTIVE',
        tool_info: { parameters: { todos: [{ text }] } },
      },
    }),
  },
];

for (const { agent, adapter, planRecord, checklistRecord } of planCases) {
  test(`${agent} overlapping text plans render separately while streaming and from saved history`, () => withDOM(root => {
    const parser: StreamState = {};
    const steps: RecordedStep[] = [];
    let nextId = 0;
    const feed = (record: object, offset = 0) => {
      for (const event of adapter.parseLine(JSON.stringify(record), parser)) {
        if (event.type === 'step') recordAgentStep(steps, event, offset, () => `${agent}-step-${nextId++}`);
      }
    };
    const message = chatMessage({
      id: 'turn', role: 'assistant', agent, text: '', status: 'streaming', steps, answerOffset: 0,
    });
    const live = createMessageNode(message, handlers);
    root.append(live.el);
    const liveUpdate = () => live.update({ ...message, steps: [...steps] });
    const openWork = (container: HTMLElement): TestElement => {
      const work = requireElement(container, '.work-block');
      if (!work.open) {
        work.open = true;
        work.dispatchEvent(new Event('toggle'));
      }
      return work;
    };
    const readRows = (work: TestElement) => requireAll(work, '.step-item').map(row => {
      if (!row.open) {
        row.open = true;
        row.dispatchEvent(new Event('toggle'));
      }
      return {
        title: requireElement(row, '.step-title').textContent,
        detail: row.querySelector('.step-detail')?.textContent ?? '',
        state: row.dataset.state,
      };
    });

    feed(planRecord('started', 0, 'Rencana A'));
    liveUpdate();
    let work = openWork(live.el);
    expect(work.dataset.state).toBe('running');
    expect(readRows(work)).toEqual([{ title: 'Rencana', detail: 'Rencana A', state: 'running' }]);

    feed(planRecord('started', 1, 'Rencana B'));
    liveUpdate();
    work = openWork(live.el);
    expect(readRows(work)).toEqual([
      { title: 'Rencana', detail: 'Rencana A', state: 'running' },
      { title: 'Rencana', detail: 'Rencana B', state: 'running' },
    ]);

    feed(planRecord('completed', 0, 'Rencana A'));
    liveUpdate();
    expect(readRows(openWork(live.el))).toEqual([
      { title: 'Rencana', detail: 'Rencana A', state: 'done' },
      { title: 'Rencana', detail: 'Rencana B', state: 'running' },
    ]);

    feed(planRecord('completed', 1, 'Rencana B'));
    feed(checklistRecord('Langkah berikutnya'));
    liveUpdate();
    work = openWork(live.el);
    expect(readRows(work)).toEqual([
      { title: 'Rencana', detail: 'Rencana A', state: 'done' },
      { title: 'Rencana', detail: 'Rencana B', state: 'done' },
    ]);
    expect(live.el.querySelector('.todo-card')).not.toBeNull();

    message.text = 'Jawaban akhir.';
    message.status = 'done';
    live.update({ ...message, steps: [...steps] });
    live.cleanup?.();

    const stored = mapStoredMessage(storedRow(JSON.parse(JSON.stringify(message))));
    const history = createMessageNode(stored, handlers);
    root.append(history.el);
    const timeline = requireElement(history.el, '.message-timeline');
    const children = childElements(timeline);
    expect(children.map(el => el.className)).toEqual(['work-block', 'todo-card', 'markdown-host']);
    expect(children[0].open).toBeFalsy();
    expect(openWork(history.el).dataset.state).toBe('done');
    expect(readRows(children[0])).toEqual([
      { title: 'Rencana', detail: 'Rencana A', state: 'done' },
      { title: 'Rencana', detail: 'Rencana B', state: 'done' },
    ]);
    expect(children[0].contains(children[1])).toBe(false);
    expect(children[0].contains(children[2])).toBe(false);
    expect(renderedMarkdown(children[2]).trim()).toBe('Jawaban akhir.');
    history.cleanup?.();
  }));
}

test('narration-split steps fold into one closed work block; the answer stays outside', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Lagi. Jawaban akhir.', steps, false);
  expect(childElements(timeline.el).map(el => el.className)).toEqual(['work-block', 'markdown-host']);
  const work = requireElement(timeline.el, '.work-block');
  expect(work.open).toBeFalsy();
  expect(work.dataset.state).toBe('done');
  expect(requireElement(work, '.work-block-label').textContent).toBe('Menjalankan 1 perintah, 5 pengujian lulus');
  expect(requireElement(work, '.work-block-preview').hidden).toBe(true);
}));

test('empty reasoning and unnamed tool rows are not rendered; long commands get a one-line title', () => withDOM(() => {
  const timeline = createMessageTimeline();
  timeline.update('Awal. Lagi. Jawaban akhir.', steps, false);
  const group = requireElement(timeline.el, '.step-group');
  group.open = true;
  group.dispatchEvent(new Event('toggle'));
  const titles = requireAll(group, '.step-title').map(el => el.textContent);
  expect(titles).toHaveLength(1);
  expect(titles[0].length).toBe(80);
  expect(titles[0].endsWith('…')).toBe(true);
  expect(titles[0]).not.toContain('echo two');
}));

test('unrecognized CLI events with raw JSON stay hidden unless they failed', () => withDOM(() => {
  const raw = JSON.stringify({ id: 'item_4', type: 'tool_call', tool: 'exec' });
  const unknown = (state: AgentStep['state']): AgentStep => ({ id: `unknown-${state}`, kind: 'tool', title: 'Aktivitas agen', detail: raw, state, textOffset: 6 });
  const titlesFor = (list: AgentStep[]) => {
    const timeline = createMessageTimeline();
    timeline.update('Awal. Jawaban akhir.', list, false);
    const group = timeline.el.querySelector('.step-group') as TestElement | null;
    if (!group) return [];
    group.open = true;
    group.dispatchEvent(new Event('toggle'));
    return requireAll(group, '.step-title').map(el => el.textContent);
  };
  expect(titlesFor([unknown('done')])).toEqual([]);
  expect(titlesFor([unknown('running')])).toEqual([]);
  expect(titlesFor([unknown('error')])).toEqual(['Aktivitas agen']);
}));

test('while live the work block shows the running step', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const running: AgentStep[] = [...steps, { id: 'c', kind: 'command', title: 'Build', detail: '', state: 'running', textOffset: 20,
    info: { op: 'command', command: 'bun run build' } }];
  timeline.update('Awal. Lagi. Sedang.', running, true);
  const work = requireElement(timeline.el, '.work-block');
  expect(work.dataset.state).toBe('running');
  expect(requireElement(work, '.work-block-preview').textContent).toBe('bun run build');
}));

test('while live a question block never renders as markdown, partial or closed', () => withDOM(() => {
  const F = '`'.repeat(3);
  const block = `${F}stasiunai-question\nPakai warna apa?\n- Merah\n- Biru\n${F}\n`;
  const shown = (timeline: ReturnType<typeof createMessageTimeline>) => requireAll(timeline.el, '.markdown-host')
    .map(host => (host.shadowRoot as unknown as TestElement).querySelector('.plain-fallback')?.textContent ?? '').join('');
  // Fresh timeline per cut: live markdown updates may be batched.
  for (const cut of [block.indexOf('-qu'), block.indexOf('Pakai'), block.indexOf('- Biru'), block.length]) {
    const timeline = createMessageTimeline();
    timeline.update(`Sebentar.\n${block.slice(0, cut)}`, [], true);
    expect(shown(timeline)).toContain('Sebentar.');
    expect(shown(timeline)).not.toContain('stasiunai');
    expect(shown(timeline)).not.toContain('Merah');
  }
  // A stopped turn keeps the block as text, so nothing is lost.
  const stopped = createMessageTimeline();
  stopped.update(`Sebentar.\n${block.slice(0, block.indexOf('- Biru'))}`, [], false);
  expect(shown(stopped)).toContain('Merah');
}));

test('updating a checklist keeps the current row and its status in place', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const todos: NonNullable<StepInfo['todos']> = [{ text: 'Tinjau', status: 'pending' }, { text: 'Uji', status: 'in_progress' }];
  const plan = agentStep({ id: 'plan', kind: 'plan', title: 'Rencana', state: 'done', info: { op: 'todo', todos } });
  const currentRow = () => requireAll(timeline.el, '.todo-item')[1];
  timeline.update('', [plan], true);
  const row = currentRow();
  const mark = requireElement(row, '.todo-mark');
  expect(row.dataset.status).toBe('in_progress');
  expect(requireElement(timeline.el, '.todo-card').dataset.live).toBe('true');
  timeline.update('', [{ ...plan, info: { op: 'todo', todos: [{ ...todos[0], status: 'completed' }, todos[1]] } }], true);
  expect(currentRow()).toBe(row);
  expect(requireElement(row, '.todo-mark')).toBe(mark);
  expect(requireElement(timeline.el, '.todo-card-title').textContent).toBe('Rencana · 1/2 selesai');
  timeline.update('Hasil uji.', [plan], false);
  expect(currentRow()).toBe(row);
  expect(requireElement(timeline.el, '.todo-card').dataset.live).toBe('false');
}));

test('rapid answer chunks coalesce and the final Markdown is rendered immediately', () => withDOM(async () => {
  const timeline = createMessageTimeline();
  timeline.update('Awal', [], true);
  const answer = requireElement(timeline.el, '.markdown-host');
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
  expect(childElements(timeline.el).map(el => el.className)).toEqual(['work-block', 'markdown-host']);
  const work = requireElement(timeline.el, '.work-block');
  const group = requireElement(work, '.step-group');
  expect(requireElement(group, 'summary').hidden).toBe(true);
  expect(group.querySelector('.step-item')).toBeNull();
  work.open = true;
  work.dispatchEvent(new Event('toggle'));
  expect(requireAll(group, '.step-item')).toHaveLength(1);
}));

const renderedMarkdown = (host: TestElement): string => {
  const shadow = host.shadowRoot as unknown as TestElement | null;
  if (!shadow) throw new Error('Expected shadowRoot on markdown host');
  return requireElement(shadow, '.plain-fallback').textContent;
};

test('a late artifact and a fallback plan leave the final answer outside the work block', () => withDOM(() => {
  const narration = 'Saya baca file.\n';
  const answer = 'Jawaban akhir.';
  const plan = '\n\n```stasiunai-plan\n- [x] Baca file\n```';
  const text = narration + answer + plan;
  const timeline = createMessageTimeline();
  timeline.update(text, [
    { id: 'read', kind: 'file', title: 'Baca', detail: 'file.md', state: 'done', textOffset: narration.length },
    agentStep({ id: 'plan', kind: 'plan', title: 'Rencana', state: 'done', textOffset: text.length,
      info: { op: 'todo', fallback: true, todos: [{ text: 'Baca file', status: 'completed' }] } }),
    { id: 'output', kind: 'file', title: 'Artefak dihasilkan', detail: '/repo/hasil.md', state: 'done',
      output: true, textOffset: text.length },
  ]);
  const children = childElements(timeline.el);
  expect(children.map(el => el.className)).toEqual(['work-block', 'todo-card', 'markdown-host']);
  expect(renderedMarkdown(children[2]).trim()).toBe(answer);
  expect(renderedMarkdown(requireElement(children[0], '.markdown-host')).trim()).toBe(narration.trim());
}));

test('plan fences stay hidden even before a checklist step exists', () => withDOM(() => {
  const timeline = createMessageTimeline();
  for (const text of ['~~~ stasiunai-pl', '~~~ stasiunai-plan\n- [', '~~~ stasiunai-plan\n* [X] Uji\n  ~~~']) {
    timeline.update(text, [], true);
    expect(timeline.el.querySelector('.markdown-host')).toBeNull();
  }
  timeline.update('~~~ stasiunai-pl', []);
  expect(timeline.el.querySelector('.markdown-host')).toBeNull();
  timeline.update('~~~ stasiunai-plan\n* [X] Uji\nJawaban akhir.', []);
  expect(renderedMarkdown(requireElement(timeline.el, '.markdown-host'))).toBe('Jawaban akhir.');
  timeline.cleanup();
}));

test('the explicit final boundary separates trailing narration from the answer', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const intro = 'Saya baca file.\n';
  const progress = 'Saya sudah memeriksanya.\n';
  timeline.update(intro + progress + 'Jawabannya.', [
    { id: 'read', kind: 'command', title: 'Baca', detail: 'isi file', state: 'done', textOffset: intro.length },
  ], false, intro.length + progress.length);
  const [work, answer] = childElements(timeline.el);
  expect(requireAll(work, '.markdown-host').map(renderedMarkdown).join('')).toContain(progress);
  expect(renderedMarkdown(answer)).toBe('Jawabannya.');
}));

const streamingCases: readonly [AgentId, string, AgentStep['kind']][] = [
  ['claude', 'sonnet', 'file'],
  ['codex', 'gpt-6.2-sol', 'command'],
  ['agy', 'gemini-4-neon-medium', 'file'],
];

for (const [agent, model, rowKind] of streamingCases) {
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
    const idle = Promise.withResolvers<void>();
    const turns = createChatTurns({
      store, getPlatform: () => platform, onTurnSettled: () => idle.resolve(),
    });
    let liveView: MessageNodeRecord | undefined;
    const liveBlocks = new Set<TestElement>();
    const previews = new Set<string>();
    const stopWatching = store.subscribe(update => {
      if (update?.message?.status !== 'streaming') return;
      liveView ??= createMessageNode(update.message, handlers);
      liveView.update(update.message);
      const block = liveView.el.querySelector('.work-block') as TestElement | null;
      if (block?.dataset.state === 'running') {
        liveBlocks.add(block);
        previews.add(requireElement(block, '.work-block-preview').textContent);
      }
    });
    expect(turns.send('Edit file uji')).toBe(true);
    await idle.promise;
    stopWatching();
    liveView?.cleanup?.();
    expect(liveBlocks.size).toBe(1);
    expect([...previews].some(Boolean)).toBe(true);
    const message = requireLast(conv.messages, 'assistant message');
    expect(message.status).toBe('done');
    expect((message.steps ?? []).some(step => step.kind === rowKind)).toBe(true);

    const view = createMessageNode(mapStoredMessage(storedRow(JSON.parse(JSON.stringify(message)))), handlers);
    root.append(view.el);
    const timeline = requireElement(view.el, '.message-timeline');
    const children = childElements(timeline);
    expect(requireAll(timeline, '.work-block')).toHaveLength(1);
    expect(children[0].open).toBeFalsy();
    const lastWorkOffset = requireLast((message.steps ?? []).filter(step => step.kind === rowKind), 'last work step').textOffset;
    const expectedAnswer = (message.text ?? '').slice(message.answerOffset ?? lastWorkOffset).trim();
    expect(expectedAnswer.length).toBeGreaterThan(5);
    expect(renderedMarkdown(requireLast(children, 'last timeline child')).trim()).toBe(expectedAnswer);
  }));
}

test('file steps show the language logo even for code files that are not artifacts', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const edit: AgentStep = { id: 'edit-ts', kind: 'file', title: 'Ubah', detail: '', state: 'done', textOffset: 6, info: { op: 'edit', path: 'src/app.ts' } };
  timeline.update('Awal. Jawaban akhir.', [edit], false);
  const group = requireElement(timeline.el, '.step-group');
  group.open = true;
  group.dispatchEvent(new Event('toggle'));
  const icon = requireElement(group, '.step-file-icon');
  expect(icon.hidden).toBe(false);
  expect(icon.dataset.file).toBe('src/app.ts');
  expect(childElements(icon)[0].dataset.lang).toBe('typescript');
}));

test('final file reports fold into one row without changing the streamed text or history', () => withDOM(root => {
  const reply = '69 tes lulus, 0 gagal.';
  const text = reply + '\n\nArtefak: /repo/src/messages.js  \nArtefak: `/repo/styles/my theme.css`';
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  timeline.update(text, [], true);
  expect(renderedMarkdown(childElements(timeline.el)[0])).toBe(text);
  timeline.update(text, []);
  expect(renderedMarkdown(childElements(timeline.el)[0])).toBe(reply);
  const files = childElements(timeline.el)[1];
  expect(files.className).toBe('answer-files');
  expect(requireElement(files, '.answer-files-preview').textContent).toBe('messages.js, my theme.css');
  expect(requireAll(files, 'code').map(node => node.textContent)).toEqual(['/repo/src/messages.js', '/repo/styles/my theme.css']);
  files.open = true;
  timeline.update(text, []);
  expect(childElements(timeline.el)[1].open).toBe(true);
  const history = createMessageTimeline();
  history.update(text, []);
  expect(childElements(history.el)[1].textContent).toBe(files.textContent);
  timeline.update(reply, []);
  expect(timeline.el.children.length).toBe(1);
}));

test('reports preserve fenced examples and prose and support a file-only answer', () => withDOM(root => {
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  const line = 'Artefak: /repo/<demo>.txt';
  for (const text of ['~~~js\n' + line, '```\n' + line + '\n```', line + '\nPenutup']) {
    timeline.update(text, []);
    expect(renderedMarkdown(childElements(timeline.el)[0])).toBe(text);
  }
  timeline.update(line, []);
  expect(timeline.el.children.length).toBe(1);
  expect(requireElement(timeline.el, 'code').textContent).toBe('/repo/<demo>.txt');
}));

test('legacy Artefak lines already listed in changed files are hidden without duplicating', () => withDOM(root => {
  const timeline = createMessageTimeline({ displayPath: path => path.replace('/r/', '') });
  root.append(timeline.el);
  const edit: AgentStep = {
    id: 'e1', kind: 'file', title: 'Edit', detail: '', state: 'done', textOffset: 0,
    info: { op: 'edit', path: '/r/styles/layout.css', added: 1, removed: 0 },
  };
  timeline.update('Selesai.\n\nArtefak: /r/styles/layout.css', [edit], false);
  expect(timeline.el.querySelector('.answer-files')).toBeNull();
  expect(renderedMarkdown(requireLast(childElements(timeline.el), 'last timeline child')).trim()).toBe('Selesai.');
}));

const RICH_ANSWER = [
  'Ringkasan hasil.', '', '> [!WARNING]', '> Periksa dulu $x_1$.', '', '| A | B |', '| - | - |', '| 1 | 2 |', '',
  '```mermaid', 'graph TD', 'A-->B', '```', '', '$$', 'a^2+b^2', '$$', '', 'Selesai.',
].join('\n');

for (const agent of ['claude', 'codex', 'agy'] as const) {
  test(`${agent} rich Markdown streams into one answer and keeps the work block, checklist, and answer after reopening`, () => withDOM(root => {
    const todo = agentStep({ id: 'todo', kind: 'plan', title: 'Rencana', state: 'done', textOffset: 0,
      info: { op: 'todo', todos: [{ text: 'Uji', status: 'completed' }] } });
    const stepList: AgentStep[] = [{ ...steps[0], textOffset: 0 }, todo];
    const message = chatMessage({ id: 'turn', role: 'assistant', agent, text: '', status: 'streaming', steps: stepList, answerOffset: 0 });
    const live = createMessageNode(message, handlers);
    root.append(live.el);
    let work: TestElement | undefined;
    for (let end = 8; end < RICH_ANSWER.length + 8; end += 8) {
      const text = RICH_ANSWER.slice(0, end);
      live.update({ ...message, text, status: end >= RICH_ANSWER.length ? 'done' : 'streaming' });
      work ??= requireElement(live.el, '.work-block');
      expect(requireAll(live.el, '.work-block')).toHaveLength(1);
      expect(requireElement(live.el, '.work-block')).toBe(work);
      expect(live.el.querySelector('.todo-card')).toBeTruthy();
    }
    const answerOf = (el: HTMLElement) => renderedMarkdown(requireLast(childElements(requireElement(el, '.message-timeline')), 'answer'));
    expect(answerOf(live.el)).toBe(RICH_ANSWER);

    const history = createMessageNode(mapStoredMessage(storedRow({ ...JSON.parse(JSON.stringify(message)), text: RICH_ANSWER, status: 'done' })), handlers);
    root.append(history.el);
    expect(requireAll(history.el, '.work-block')).toHaveLength(1);
    expect(history.el.querySelector('.todo-card')).toBeTruthy();
    expect(answerOf(history.el)).toBe(RICH_ANSWER);
    live.cleanup?.();
    history.cleanup?.();
  }));
}

test('while live the newest narration stays outside the closed work block until the turn settles', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const running: AgentStep[] = [...steps, { id: 'c', kind: 'command', title: 'Build', detail: '', state: 'running', textOffset: 13,
    info: { op: 'command', command: 'bun run build' } }];
  const text = 'Awal. Lagi. Sedang.';
  timeline.update(text, running, true);
  const work = requireElement(timeline.el, '.work-block');
  const hosts = childElements(timeline.el).filter(el => el.className === 'markdown-host');
  expect(hosts.length).toBeGreaterThan(0);
  expect(requireAll(work, '.markdown-host').length).toBeLessThan(2);
  const liveHosts = hosts.length;
  timeline.update(text, running.map(step => ({ ...step, state: 'done' })), false);
  expect(childElements(timeline.el).filter(el => el.className === 'markdown-host').length).toBeLessThanOrEqual(liveHosts);
}));
