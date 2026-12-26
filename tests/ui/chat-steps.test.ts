import { expect, test } from 'bun:test';
import * as claude from '../../src/core/agents/claude.js';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import { claudeStepInfo, codexStepInfo, agyStepInfo, lineDiff, sanitizeStepInfo } from '../../src/core/step-info.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { changedFiles, displayPath, parseTestResult, summarizeSteps } from '../../src/ui/step-summary.js';
import { createCommandView, createDiffView, languageForPath } from '../../src/ui/step-views.js';
import type { StreamState } from '../../src/core/agents/stream-state.js';
import type { MessageRecord } from '../../src/core/store/records.js';
import type { RecordedStep } from '../../src/core/types.js';
import type { AgentStep } from '../../src/ui/state.js';
import { childElements, requireAll, requireElement, withDOM } from './dom-fixture.js';
import { agentStep, partial, storedRow } from './partial-fixtures.js';

test('lineDiff keeps shared lines and counts additions and removals', () => {
  expect(lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual({
    added: 2, removed: 1, diff: [' a', '-b', '+B', ' c', '+d'],
  });
  expect(lineDiff('', 'x\ny')).toEqual({ added: 2, removed: 0, diff: ['+x', '+y'] });
});

test('Claude tool input becomes structured step info that survives the tool result', () => {
  const edit = claudeStepInfo('Edit', { file_path: '/p/a.js', old_string: 'x', new_string: 'x\ny' });
  expect(edit).toEqual({ op: 'edit', path: '/p/a.js', added: 1, removed: 0, diff: [' x', '+y'] });
  expect(claudeStepInfo('Write', { file_path: '/p/b.js', content: '1\n2\n' }))
    .toMatchObject({ op: 'create', added: 2, removed: 0 });
  expect(claudeStepInfo('TodoWrite', { todos: [
    { content: 'Cari event', status: 'in_progress' }, { content: 'Tes', status: 'bogus' },
  ] })).toEqual({ op: 'todo', todos: [
    { text: 'Cari event', status: 'in_progress' }, { text: 'Tes', status: 'pending' },
  ] });

  const state: StreamState = {};
  const events = [
    { type: 'assistant', message: { id: 'm', content: [
      { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/p/a.js', old_string: 'a', new_string: 'b' } },
    ] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'updated' }] } },
  ].flatMap(record => claude.parseLine(JSON.stringify(record), state)).filter(event => event.type === 'step');
  const steps: RecordedStep[] = [];
  let id = 0;
  for (const event of events) recordAgentStep(steps, event, 0, () => `s${id++}`);
  expect(steps).toHaveLength(1);
  expect(steps[0]).toMatchObject({ state: 'done', detail: 'updated', info: { op: 'edit', added: 1, removed: 1 } });
});

test('overlapping tool calls with the same label retain their own outcomes and positions', () => {
  const steps: RecordedStep[] = [];
  const append = (key: string, state: RecordedStep['state'], detail: string, offset: number) => recordAgentStep(steps,
    { type: 'step', key, state, detail, kind: 'file', title: 'Baca' }, offset, () => String(steps.length));
  append('a', 'running', 'a.md', 0);
  append('b', 'running', 'b.md', 5);
  append('a', 'done', 'isi A', 10);
  append('a', 'done', 'isi A', 11);
  append('b', 'error', 'gagal membaca B', 12);
  expect(steps.map(({ key, state, detail, textOffset }) => [key, state, detail, textOffset])).toEqual([
    ['a', 'done', 'isi A', 0],
    ['b', 'error', 'gagal membaca B', 5],
  ]);
});

test('legacy text plan steps without keys still merge by the running fallback', () => {
  const steps: RecordedStep[] = [{
    id: 'old-plan', kind: 'plan', title: 'Rencana', detail: 'Rencana lama', state: 'running', textOffset: 4,
  }];
  recordAgentStep(steps, {
    type: 'step', kind: 'plan', title: 'Rencana', detail: 'Rencana selesai', state: 'done',
  }, 20, () => 'unexpected');
  expect(steps).toEqual([{
    id: 'old-plan', kind: 'plan', title: 'Rencana', detail: 'Rencana selesai', state: 'done', textOffset: 4,
  }]);
});

test('Codex items map to file lists, commands and an in-progress todo', () => {
  expect(codexStepInfo({ type: 'file_change', changes: [{ path: '/p/a', kind: 'add' }, { path: '/p/b', kind: 'update' }] }))
    .toEqual({ op: 'edit', path: '/p/a', files: [{ path: '/p/a', op: 'create' }, { path: '/p/b', op: 'edit' }] });
  expect(codexStepInfo({ type: 'todo_list', items: [
    { text: 'satu', completed: true }, { text: 'dua', completed: false }, { text: 'tiga', completed: false },
  ] })?.todos?.map(todo => todo.status)).toEqual(['completed', 'in_progress', 'pending']);
});

test('stored step info is sanitized and test output is summarized', () => {
  expect(sanitizeStepInfo({ op: 'edit', path: '/a', added: -1, diff: ['+x', 5], extra: 1 }))
    .toEqual({ op: 'edit', path: '/a', diff: ['+x'] });
  expect(sanitizeStepInfo({ op: '<img>' })).toBeUndefined();
  expect(parseTestResult(' 197 pass\n 3 skip\n 0 fail\n')).toEqual({ passed: 197, skipped: 3, failed: 0 });
  expect(parseTestResult('Tests: 1 failed, 4 passed, 5 total')).toEqual({ passed: 4, skipped: 0, failed: 1 });
  expect(displayPath('/repo/src/a.js', '/repo')).toBe('src/a.js');

  const steps: AgentStep[] = [
    { id: '1', kind: 'file', title: 'Edit', detail: '', state: 'done', info: { op: 'edit', path: '/r/a.js', added: 3, removed: 1 } },
    { id: '2', kind: 'file', title: 'Edit', detail: '', state: 'done', info: { op: 'edit', path: '/r/a.js', added: 1, removed: 0 } },
    { id: '3', kind: 'file', title: 'Write', detail: '', state: 'done', info: { op: 'create', path: '/r/b.js', added: 5 } },
    { id: '4', kind: 'command', title: 'Bash', detail: ' 12 pass\n 0 fail', state: 'done', info: { op: 'command', command: 'bun test' } },
    { id: '5', kind: 'command', title: 'Bash', detail: '', state: 'done', info: { op: 'command', command: 'ls' } },
  ];
  expect(summarizeSteps(steps)).toBe('Mengedit 1 file, membuat 1 file, menjalankan 1 perintah, 12 pengujian lulus');
  expect(changedFiles(steps)).toEqual([
    { path: '/r/a.js', op: 'edit', added: 4, removed: 1 },
    { path: '/r/b.js', op: 'create', added: 5, removed: 0 },
  ]);
});

test('assistant messages render diffs, command blocks, a todo card and the changed-files card', () => withDOM(root => {
  const opened: (string | undefined)[] = [];
  const longOutput = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  const message = mapStoredMessage(storedRow({
    id: 'a', role: 'assistant', text: 'Selesai.', status: 'done',
    steps: [
      partial<RecordedStep>({ id: 't', kind: 'plan', title: 'TodoWrite', state: 'done', textOffset: 0,
        info: { op: 'todo', todos: [{ text: 'Baca', status: 'completed' }, { text: 'Tulis', status: 'in_progress' }] } }),
      { id: 'e', kind: 'file', title: 'Edit', detail: 'ok', state: 'done', textOffset: 0,
        info: { op: 'edit', path: '/r/src/a.js', added: 1, removed: 1, diff: ['-a', '+b'] } },
      { id: 'c', kind: 'command', title: 'Bash', detail: longOutput, state: 'done', textOffset: 0,
        info: { op: 'command', command: 'ls' } },
      ...['b', 'c', 'd', 'e'].map((name): RecordedStep => ({ id: `w${name}`, kind: 'file', title: 'Write', detail: '', state: 'done',
        textOffset: 0, info: { op: 'create', path: `/r/${name}.js`, added: 2 } })),
    ],
  }));
  const record = createMessageNode(message, {
    onRetry() {}, onOpenChanges: path => opened.push(path), displayPath: path => path.replace('/r/', ''),
  });
  root.append(record.el);

  const timeline = requireElement(record.el, '.message-timeline');
  expect(childElements(timeline).map(el => el.className)).toEqual(['work-block', 'todo-card', 'markdown-host']);
  expect(requireElement(record.el, '.todo-card-title').textContent).toBe('Rencana · 1/2 selesai');
  expect(requireAll(record.el, '.todo-item').map(item => item.dataset.status)).toEqual(['completed', 'in_progress']);

  const group = requireElement(timeline, '.step-group');
  expect(requireElement(group, '.step-group-label').textContent)
    .toBe('Mengedit 1 file, membuat 4 file, menjalankan 1 perintah');
  expect(requireElement(group, '.step-stats').textContent).toBe('+9−1');
  group.open = true;
  group.dispatchEvent(new Event('toggle'));
  const [edit, command] = requireAll(group, '.step-item');
  expect(requireElement(edit, '.step-title').textContent).toBe('src/a.js');
  edit.open = true;
  edit.dispatchEvent(new Event('toggle'));
  expect(requireAll(edit, '.step-diff-line').map(line => line.className))
    .toEqual(['step-diff-line is-del', 'step-diff-line is-add']);
  command.open = true;
  command.dispatchEvent(new Event('toggle'));
  expect(command.dataset.kind).toBe('command');
  expect(requireElement(command, '.step-command-line-text').textContent).toBe('$ ls');
  const output = requireElement(command, '.step-command-output-text');
  expect(output.textContent).toBe(longOutput.split('\n').slice(0, 6).join('\n'));
  const more = requireElement(command, '.step-more');
  expect(more.textContent).toBe('Tampilkan semua (20 baris)');
  more.dispatchEvent(new Event('click'));
  expect(output.textContent).toBe(longOutput);
  expect(document.activeElement).toBe(output);

  const card = requireElement(record.el, '.turn-changes');
  expect(card.hidden).toBe(false);
  expect(requireElement(card, '.turn-changes-label').textContent).toBe('5 file diubah');
  expect(requireElement(card, '.turn-changes-title').querySelector('.step-stats')).toBeTruthy();
  expect(card.querySelector('.turn-changes-open')).toBeNull();
  expect(requireAll(card, '.turn-changes-file')).toHaveLength(3);
  const showMore = requireElement(card, '.turn-changes-more');
  expect(showMore.textContent).toBe('Tampilkan 2 lagi');
  showMore.dispatchEvent(new Event('click'));
  expect(requireAll(card, '.turn-changes-file')).toHaveLength(5);
  expect(showMore.hidden).toBe(true);
  const firstFile = requireElement(card, '.turn-changes-name');
  firstFile.dispatchEvent(new Event('click'));
  expect(opened).toEqual([firstFile.title]);

  record.update({ ...message, status: 'streaming' });
  expect(card.hidden).toBe(true);
}));

test('diff and command lines are syntax-coloured through DOMPurify, plain without the libraries', () => {
  const calls: string[] = [];
  const hljs = {
    getLanguage: (language: string) => ['javascript', 'bash'].includes(language),
    highlight(text: string, { language }: { language: string }) {
      calls.push(language);
      return { value: `<span class="hljs-keyword">${text}</span>` };
    },
  };
  const DOMPurify = {
    sanitize(html: string, options: object) {
      expect(options).toMatchObject({ ALLOWED_TAGS: ['span'], ALLOWED_ATTR: ['class'], RETURN_DOM_FRAGMENT: true });
      const span = document.createElement('span');
      span.className = 'hljs-keyword';
      span.textContent = html.replace(/<[^>]+>/g, '');
      const fragment = document.createDocumentFragment();
      fragment.append(span);
      return fragment;
    },
  };
  return withDOM(() => {
    expect(languageForPath('/r/src/a.test.js')).toBe('javascript');
    expect(languageForPath('/r/Makefile')).toBe('');
    const diff = createDiffView(['-const a = 1;', '+const a = 2;', '@…'], '/r/a.js');
    const codes = requireAll(diff, '.step-diff-code');
    expect(requireElement(codes[0], '.hljs-keyword').textContent).toBe('const a = 1;');
    expect(codes[2].querySelector('.hljs-keyword')).toBeNull();
    const command = createCommandView('cd /r && bun test', '', 'done');
    expect(requireElement(command, '.step-command-prompt').textContent).toBe('$ ');
    expect(requireElement(command, '.hljs-keyword').textContent).toBe('cd /r && bun test');
    expect(calls).toEqual(['javascript', 'javascript', 'bash']);
    const plain = createDiffView(['+x'], '/r/notes.unknownext');
    expect(plain.querySelector('.hljs-keyword')).toBeNull();
    expect(requireElement(plain, '.step-diff-code').textContent).toBe('x');
  }, { highlighter: hljs, purifier: DOMPurify });
});

test('Codex diffs and Antigravity write_file/edit_file schemas produce consistent stats', () => {
  const codex = codexStepInfo({
    type: 'file_change',
    changes: [{
      path: '/r/styles/layout.css',
      kind: 'update',
      diff: '--- a/styles/layout.css\n+++ b/styles/layout.css\n@@ -1 +1,2 @@\n-color: red;\n+color: blue;\n+margin: 0;',
    }],
  });
  expect(codex).toMatchObject({ op: 'edit', path: '/r/styles/layout.css', added: 2, removed: 1 });
  expect(changedFiles([agentStep({ id: 'cx', kind: 'file', title: 'Perubahan file', state: 'done', info: codex })]))
    .toEqual([{ path: '/r/styles/layout.css', op: 'edit', added: 2, removed: 1 }]);

  expect(agyStepInfo('write_file', { Path: '/r/a.js', Content: 'const a = 1;\n' }))
    .toMatchObject({ op: 'create', path: '/r/a.js', added: 1, removed: 0 });
  expect(agyStepInfo('edit_file', { Path: '/r/a.js', Target: 'const a = 1;', Replacement: 'const a = 2;' }))
    .toMatchObject({ op: 'edit', path: '/r/a.js', added: 1, removed: 1 });
  expect(agyStepInfo('edit_file', {
    Path: '/r/a.js',
    Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd\ne' }],
  })).toMatchObject({ op: 'edit', path: '/r/a.js', added: 3, removed: 2 });
  expect(agyStepInfo('Read src/ui/editor-surface.js', { Path: '/r/src/ui/editor-surface.js' }))
    .toEqual({ op: 'read', path: '/r/src/ui/editor-surface.js' });
  expect(agyStepInfo('src/ui/editor-surface.js', { Path: '/r/src/ui/editor-surface.js' }))
    .toBeUndefined();
  expect(agyStepInfo('code-editor-window.js', { Path: '/r/src/ui/code-editor-window.js' }))
    .toBeUndefined();
  expect(agyStepInfo('Edit src/ui/create-modal.js', { Path: '/r/src/ui/create-modal.js', Target: 'a', Replacement: 'b' }))
    .toMatchObject({ op: 'edit', path: '/r/src/ui/create-modal.js', added: 1, removed: 1 });
});

test('changed workspace files are not duplicated in the Artefak card, and Artefak summary keeps a space', () => withDOM(root => {
  // Keep `managedArtifacts` at top level as written; mapStoredMessage reads `row.meta`, not this field.
  const message = mapStoredMessage({
    ...storedRow({
      id: 'dup', role: 'assistant', status: 'done',
      text: 'Selesai.\n\nArtefak: /r/styles/layout.css\nArtefak: /out/report.html',
      steps: [
        { id: 'e', kind: 'file', title: 'Edit', detail: 'ok', state: 'done', textOffset: 0,
          info: { op: 'edit', path: '/r/styles/layout.css', added: 1, removed: 0, diff: ['+a'] } },
        { id: 'o1', kind: 'file', title: 'Artefak dihasilkan', detail: '/r/styles/layout.css', state: 'done', output: true },
        { id: 'o2', kind: 'file', title: 'Artefak dihasilkan', detail: '/out/report.html', state: 'done', output: true },
      ],
    }),
    managedArtifacts: true,
  } as MessageRecord);
  const record = createMessageNode(message, {
    onRetry() {},
    onOpenChanges() {},
    onOpenArtifact() {},
    displayPath: path => path.replace('/r/', ''),
  });
  root.append(record.el);
  const deliveries = requireElement(record.el, '.answer-files');
  const changes = requireElement(record.el, '.turn-changes');
  expect(deliveries.hidden).toBe(false);
  expect(requireElement(deliveries, 'summary').textContent).toContain('Artefak 1');
  expect(requireAll(deliveries, 'code').map(node => node.textContent)).toEqual(['/out/report.html']);
  expect(changes.hidden).toBe(false);
  expect(requireElement(changes, '.turn-changes-label').textContent).toBe('1 file diubah');
  expect(requireElement(changes, '.turn-changes-name').textContent).toBe('styles/layout.css');
}));
