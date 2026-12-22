import { expect, test } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createStore } from '../../src/ui/state.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createChatTurns } from '../../src/ui/turns.js';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import * as claude from '../../src/core/agents/claude.js';
import * as codex from '../../src/core/agents/codex.js';
import * as agy from '../../src/core/agents/agy.js';
import { waitFor, withDOM } from './dom-fixture.js';

const steps = [
  { id: 'a', kind: 'command', title: 'Perintah', detail: 'ok', state: 'done', textOffset: 6,
    info: { op: 'command', command: `cd /repo; ${'x'.repeat(120)}\necho two` } },
  { id: 'think', kind: 'thinking', title: 'Penalaran', detail: '', state: 'done', textOffset: 6 },
  { id: 'tool', kind: 'tool', title: 'Aktivitas agen', detail: '', state: 'done', textOffset: 6 },
  { id: 'b', kind: 'command', title: 'Tes', detail: '5 pass', state: 'done', textOffset: 13,
    info: { op: 'command', command: 'bun test' } },
];

for (const [agent, adapter] of Object.entries({ claude, codex, agy })) {
  test(`${agent} background capture renders a stable work-block row and survives history mapping`, async () => {
    const records = (await Bun.file(new URL(`../../docs/reference/cli-samples/${agent}-background.jsonl`, import.meta.url)).text())
      .trim().split('\n');
    const parser = {};
    const parsed = records.flatMap(line => {
      const events = adapter.parseLine(line, parser);
      if (events.some(event => event.type === 'done')) parser.backgroundOnly = true;
      return events;
    });
    if (agent === 'claude') {
      const answers = parsed.filter(event => event.type === 'text').map(event => event.delta).join('');
      expect(answers).toContain('MAIN-READY');
      // Claude may continue the reply when a finished background task reports back.
      expect(answers).toContain('Both tasks are now done');
      expect(answers.startsWith('7 + 8')).toBe(false);
    }
    const events = parsed.filter(event => event.type === 'step' && event.background);
    const start = events.find(event => event.state === 'running');
    expect(start?.key).toBeTruthy();
    let end = events.find(event => event.key === start.key && event.state === 'done');
    if (agent === 'codex') {
      const command = events.find(event => event.kind === 'command' && event.state === 'running');
      expect(command?.title).toContain('sleep 6');
      expect(events.some(event => event.key === command.key && event.state === 'done')).toBe(true);
      // This CLI build omits wait results. Feed an explicit agents_states result to test the
      // supported structured status without claiming the recorder observed it.
      const receiver = start.key.slice('subagent:'.length);
      end = adapter.parseLine(JSON.stringify({ type: 'item.completed', item: {
        type: 'collab_tool_call', tool: 'wait', id: 'wait-result',
        agents_states: { [receiver]: { status: 'completed', message: 'Hasil subagen' } },
      } }), parser)[0];
    }
    expect(end).toMatchObject({ key: start.key, state: 'done', background: true });

    await withDOM(root => {
      const steps = [];
      const message = { id: 'turn', role: 'assistant', agent, text: 'Jawaban utama', status: 'streaming', steps, answerOffset: 0 };
      recordAgentStep(steps, start, 0, () => 'same-step');
      const record = createMessageNode(message, {});
      root.append(record.el);
      const work = root.querySelector('.work-block');
      work.open = true;
      work.dispatchEvent(new Event('toggle'));
      const row = work.querySelector('.step-item');
      expect(row.querySelector('.step-background').textContent).toBe('Latar belakang');
      expect(row.dataset.state).toBe('running');
      recordAgentStep(steps, end, 0, () => 'unexpected');
      record.update({ ...message, status: 'done' });
      expect(work.querySelector('.step-item')).toBe(row);
      expect(row.dataset.state).toBe('done');
      const reopened = mapStoredMessage({ ...JSON.parse(JSON.stringify(message)), status: 'done' });
      expect(reopened.steps[0]).toMatchObject({ id: 'same-step', background: true, state: 'done' });
      const history = createMessageNode(reopened, {});
      const reopenedWork = history.el.querySelector('.work-block');
      reopenedWork.open = true;
      reopenedWork.dispatchEvent(new Event('toggle'));
      expect(reopenedWork.querySelector('.step-background').hidden).toBe(false);
      expect(history.el.querySelector('.message-timeline').children.at(-1).className).toBe('markdown-host');
      record.cleanup();
      history.cleanup();
    });
  });
}

for (const [agent, adapter, planRecord, checklistRecord] of [
  ['codex', codex,
    (stage, slot, text) => ({
      type: `item.${stage}`, item: { type: 'plan', id: slot === 0 ? 'plan-a' : 'plan-b', text },
    }),
    (text) => ({
      type: 'item.completed', item: { type: 'todo_list', id: 'todo-1', items: [{ text, completed: false }] },
    })],
  ['agy', agy,
    (stage, slot, text) => ({
      event: 'step_update',
      step_update: {
        step_index: slot === 0 ? 11 : 12, step_type: 'plan', state: stage === 'started' ? 'ACTIVE' : 'DONE', text,
      },
    }),
    (text) => ({
      event: 'step_update',
      step_update: {
        step_type: 'tool_call', tool_name: 'plan', step_index: 13, state: 'ACTIVE',
        tool_info: { parameters: { todos: [{ text }] } },
      },
    })],
]) {
  test(`${agent} overlapping text plans render separately while streaming and from saved history`, () => withDOM(root => {
    const parser = {};
    const steps = [];
    let nextId = 0;
    const feed = (record, offset = 0) => {
      for (const event of adapter.parseLine(JSON.stringify(record), parser)) {
        if (event.type === 'step') recordAgentStep(steps, event, offset, () => `${agent}-step-${nextId++}`);
      }
    };
    const message = {
      id: 'turn', role: 'assistant', agent, text: '', status: 'streaming', steps, answerOffset: 0,
    };
    const live = createMessageNode(message, {});
    root.append(live.el);
    const liveUpdate = () => live.update({ ...message, steps: [...steps] });
    const openWork = container => {
      const work = container.querySelector('.work-block');
      if (!work.open) {
        work.open = true;
        work.dispatchEvent(new Event('toggle'));
      }
      return work;
    };
    const readRows = work => work.querySelectorAll('.step-item').map(row => {
      if (!row.open) {
        row.open = true;
        row.dispatchEvent(new Event('toggle'));
      }
      return {
        title: row.querySelector('.step-title').textContent,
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
    live.cleanup();

    const stored = mapStoredMessage(JSON.parse(JSON.stringify(message)));
    const history = createMessageNode(stored, {});
    root.append(history.el);
    const timeline = history.el.querySelector('.message-timeline');
    expect(timeline.children.map(el => el.className)).toEqual(['work-block', 'todo-card', 'markdown-host']);
    expect(timeline.children[0].open).toBeFalsy();
    expect(openWork(history.el).dataset.state).toBe('done');
    expect(readRows(timeline.children[0])).toEqual([
      { title: 'Rencana', detail: 'Rencana A', state: 'done' },
      { title: 'Rencana', detail: 'Rencana B', state: 'done' },
    ]);
    expect(timeline.children[0].contains(timeline.children[1])).toBe(false);
    expect(timeline.children[0].contains(timeline.children[2])).toBe(false);
    expect(renderedMarkdown(timeline.children[2]).trim()).toBe('Jawaban akhir.');
    history.cleanup();
  }));
}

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

test('unrecognized CLI events with raw JSON stay hidden unless they failed', () => withDOM(() => {
  const raw = JSON.stringify({ id: 'item_4', type: 'tool_call', tool: 'exec' });
  const unknown = state => ({ id: `unknown-${state}`, kind: 'tool', title: 'Aktivitas agen', detail: raw, state, textOffset: 6 });
  const titlesFor = list => {
    const timeline = createMessageTimeline();
    timeline.update('Awal. Jawaban akhir.', list, false);
    const group = timeline.el.querySelector('.step-group');
    if (!group) return [];
    group.open = true;
    group.dispatchEvent(new Event('toggle'));
    return group.querySelectorAll('.step-title').map(el => el.textContent);
  };
  expect(titlesFor([unknown('done')])).toEqual([]);
  expect(titlesFor([unknown('running')])).toEqual([]);
  expect(titlesFor([unknown('error')])).toEqual(['Aktivitas agen']);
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

test('while live a question block never renders as markdown, partial or closed', () => withDOM(() => {
  const F = '`'.repeat(3);
  const block = `${F}stasiunai-question\nPakai warna apa?\n- Merah\n- Biru\n${F}\n`;
  const shown = timeline => timeline.el.querySelectorAll('.markdown-host')
    .map(host => host.shadowRoot.querySelector('.plain-fallback')?.textContent ?? '').join('');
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

test('plan fences stay hidden even before a checklist step exists', () => withDOM(() => {
  const timeline = createMessageTimeline();
  for (const text of ['~~~ stasiunai-pl', '~~~ stasiunai-plan\n- [', '~~~ stasiunai-plan\n* [X] Uji\n  ~~~']) {
    timeline.update(text, [], true);
    expect(timeline.el.querySelector('.markdown-host')).toBeNull();
  }
  timeline.update('~~~ stasiunai-pl', []);
  expect(timeline.el.querySelector('.markdown-host')).toBeNull();
  timeline.update('~~~ stasiunai-plan\n* [X] Uji\nJawaban akhir.', []);
  expect(renderedMarkdown(timeline.el.querySelector('.markdown-host'))).toBe('Jawaban akhir.');
  timeline.cleanup();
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

test('file steps show the language logo even for code files that are not artifacts', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const edit = { id: 'edit-ts', kind: 'file', title: 'Ubah', detail: '', state: 'done', textOffset: 6, info: { op: 'edit', path: 'src/app.ts' } };
  timeline.update('Awal. Jawaban akhir.', [edit], false);
  const group = timeline.el.querySelector('.step-group');
  group.open = true;
  group.dispatchEvent(new Event('toggle'));
  const icon = group.querySelector('.step-file-icon');
  expect(icon.hidden).toBe(false);
  expect(icon.dataset.file).toBe('src/app.ts');
  expect(icon.children[0].dataset.lang).toBe('typescript');
}));

test('final file reports fold into one row without changing the streamed text or history', () => withDOM(root => {
  const reply = '69 tes lulus, 0 gagal.';
  const text = reply + '\n\nArtefak: /repo/src/messages.js  \nArtefak: `/repo/styles/my theme.css`';
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  timeline.update(text, [], true);
  expect(renderedMarkdown(timeline.el.children[0])).toBe(text);
  timeline.update(text, []);
  expect(renderedMarkdown(timeline.el.children[0])).toBe(reply);
  const files = timeline.el.children[1];
  expect(files.className).toBe('answer-files');
  expect(files.querySelector('.answer-files-preview').textContent).toBe('messages.js, my theme.css');
  expect(files.querySelectorAll('code').map(node => node.textContent)).toEqual(['/repo/src/messages.js', '/repo/styles/my theme.css']);
  files.open = true;
  timeline.update(text, []);
  expect(timeline.el.children[1].open).toBe(true);
  const history = createMessageTimeline();
  history.update(text, []);
  expect(history.el.children[1].textContent).toBe(files.textContent);
  timeline.update(reply, []);
  expect(timeline.el.children.length).toBe(1);
}));

test('reports preserve fenced examples and prose and support a file-only answer', () => withDOM(root => {
  const timeline = createMessageTimeline();
  root.append(timeline.el);
  const line = 'Artefak: /repo/<demo>.txt';
  for (const text of ['~~~js\n' + line, '```\n' + line + '\n```', line + '\nPenutup']) {
    timeline.update(text, []);
    expect(renderedMarkdown(timeline.el.children[0])).toBe(text);
  }
  timeline.update(line, []);
  expect(timeline.el.children.length).toBe(1);
  expect(timeline.el.querySelector('code').textContent).toBe('/repo/<demo>.txt');
}));

test('legacy Artefak lines already listed in changed files are hidden without duplicating', () => withDOM(root => {
  const timeline = createMessageTimeline({ displayPath: path => path.replace('/r/', '') });
  root.append(timeline.el);
  const edit = {
    id: 'e1', kind: 'file', title: 'Edit', detail: '', state: 'done', textOffset: 0,
    info: { op: 'edit', path: '/r/styles/layout.css', added: 1, removed: 0 },
  };
  timeline.update('Selesai.\n\nArtefak: /r/styles/layout.css', [edit], false);
  expect(timeline.el.querySelector('.answer-files')).toBeNull();
  expect(renderedMarkdown(timeline.el.children.at(-1)).trim()).toBe('Selesai.');
}));

const RICH_ANSWER = [
  'Ringkasan hasil.', '', '> [!WARNING]', '> Periksa dulu $x_1$.', '', '| A | B |', '| - | - |', '| 1 | 2 |', '',
  '```mermaid', 'graph TD', 'A-->B', '```', '', '$$', 'a^2+b^2', '$$', '', 'Selesai.',
].join('\n');

for (const agent of ['claude', 'codex', 'agy']) {
  test(`${agent} rich Markdown streams into one answer and keeps the work block, checklist, and answer after reopening`, () => withDOM(root => {
    const todo = { id: 'todo', kind: 'plan', title: 'Rencana', state: 'done', textOffset: 0,
      info: { op: 'todo', todos: [{ text: 'Uji', status: 'completed' }] } };
    const stepList = [{ ...steps[0], textOffset: 0 }, todo];
    const message = { id: 'turn', role: 'assistant', agent, text: '', status: 'streaming', steps: stepList, answerOffset: 0 };
    const live = createMessageNode(message, {});
    root.append(live.el);
    let work;
    for (let end = 8; end < RICH_ANSWER.length + 8; end += 8) {
      const text = RICH_ANSWER.slice(0, end);
      live.update({ ...message, text, status: end >= RICH_ANSWER.length ? 'done' : 'streaming' });
      work ??= live.el.querySelector('.work-block');
      expect(live.el.querySelectorAll('.work-block')).toHaveLength(1);
      expect(live.el.querySelector('.work-block')).toBe(work);
      expect(live.el.querySelector('.todo-card')).toBeTruthy();
    }
    const answerOf = el => el.querySelector('.message-timeline').children.at(-1).shadowRoot.querySelector('.plain-fallback').textContent;
    expect(answerOf(live.el)).toBe(RICH_ANSWER);

    const history = createMessageNode(mapStoredMessage({ ...JSON.parse(JSON.stringify(message)), text: RICH_ANSWER, status: 'done' }), {});
    root.append(history.el);
    expect(history.el.querySelectorAll('.work-block')).toHaveLength(1);
    expect(history.el.querySelector('.todo-card')).toBeTruthy();
    expect(answerOf(history.el)).toBe(RICH_ANSWER);
    live.cleanup();
    history.cleanup();
  }));
}

test('while live the newest narration stays outside the closed work block until the turn settles', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const running = [...steps, { id: 'c', kind: 'command', title: 'Build', detail: '', state: 'running', textOffset: 13,
    info: { op: 'command', command: 'bun run build' } }];
  const text = 'Awal. Lagi. Sedang.';
  timeline.update(text, running, true);
  const work = timeline.el.querySelector('.work-block');
  const hosts = timeline.el.children.filter(el => el.className === 'markdown-host');
  expect(hosts.length).toBeGreaterThan(0);
  expect(work.querySelectorAll('.markdown-host').length).toBeLessThan(2);
  const liveHosts = hosts.length;
  timeline.update(text, running.map(step => ({ ...step, state: 'done' })), false);
  expect(timeline.el.children.filter(el => el.className === 'markdown-host').length).toBeLessThanOrEqual(liveHosts);
}));
