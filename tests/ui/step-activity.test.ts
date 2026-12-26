import { expect, test } from 'bun:test';
import { recordAgentStep } from '../../src/core/agent-steps.js';
import type { AgentEvent, AgentId, RecordedStep, StepInfo } from '../../src/core/types.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { isReadCommand, splitByActivity } from '../../src/ui/step-activity.js';
import type { AgentStep } from '../../src/ui/state.js';
import { childElements, requireAll, requireElement, requireLast, withDOM } from './dom-fixture.js';

const at = <T>(items: readonly T[], index: number): T => {
  const item = items.at(index);
  if (item === undefined) throw new Error(`Expected item at index ${index}`);
  return item;
};
import { importModule } from './import-module.js';

type WorkItem = [op: 'read' | 'edit' | 'run', value: string];
type TimelineView = ReturnType<typeof createMessageTimeline>;
type AgentParser = { parseLine: (line: string, state: Record<string, unknown>) => AgentEvent[] };

const FILES = ['a.js', 'b.js', 'c.js', 'd.js'];
/** The same work in each CLI's own event format: read 4 files, edit 3, run 3 commands. */
const WORK: WorkItem[] = [...FILES.map((file): WorkItem => ['read', file]), ...FILES.slice(0, 3).map((file): WorkItem => ['edit', file]),
  ['run', 'bun run build'], ['run', 'git commit -m x'], ['run', 'node tool.js']];

const lines: Record<AgentId, (work: WorkItem, id: number) => unknown[]> = {
  claude: ([op, value], id) => {
    const [name, input] = op === 'read' ? ['Read', { file_path: `/p/${value}` }]
      : op === 'edit' ? ['Edit', { file_path: `/p/${value}`, old_string: 'x', new_string: 'y' }] : ['Bash', { command: value }];
    return [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${id}`, name, input }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${id}`, content: 'ok' }] } },
    ];
  },
  codex: ([op, value], id) => ['item.started', 'item.completed'].map((type, done) => ({
    type,
    item: op === 'edit'
      ? { id: `i${id}`, type: 'file_change', changes: [{ path: `/p/${value}`, kind: 'update' }], status: done ? 'completed' : 'in_progress' }
      : { id: `i${id}`, type: 'command_execution', aggregated_output: done ? 'ok' : '', exit_code: done ? 0 : null,
        status: done ? 'completed' : 'in_progress',
        command: `/bin/zsh -lc '${op === 'read' ? `sed -n 1,80p ${value}` : value}'` },
  })),
  agy: ([op, value], id) => ['ACTIVE', 'DONE'].map(state => {
    const [name, parameters] = op === 'read' ? ['view_file', { AbsolutePath: `/p/${value}` }]
      : op === 'edit' ? ['replace_file_content', { TargetFile: `/p/${value}`, TargetContent: 'x', ReplacementContent: 'y' }]
        : ['run_command', { CommandLine: value }];
    return { event: 'step_update', step_update: { conversation_id: 'c', step_index: id + 1, state, step_type: 'tool',
      tool_name: name, tool_info: { name, parameters, ...(state === 'DONE' ? { result: 'ok' } : {}) } } };
  }),
};

const groupsOf = (view: TimelineView) => requireAll<HTMLDetailsElement>(view.el, '.step-group');
const labelsOf = (view: TimelineView) => groupsOf(view).map(group => requireElement(group, '.step-group-label').textContent);
const toggle = (el: HTMLDetailsElement, open: boolean) => { el.open = open; el.dispatchEvent(new Event('toggle')); };

for (const [agent, readLabel] of [['claude', 'Membaca 4 file'], ['codex', 'Membaca lewat 4 perintah'], ['agy', 'Membaca 4 file']] as Array<[AgentId, string]>) {
  test(`${agent} splits a long run by activity, the same live and from history`, async () => {
    const { parseLine } = await importModule<AgentParser>(`../../src/core/agents/${agent}.js`);
    await withDOM(() => {
      const live = createMessageTimeline();
      const steps: RecordedStep[] = [];
      const state: Record<string, unknown> = {};
      let firstRow: HTMLDetailsElement | undefined;
      WORK.forEach((work, index) => {
        for (const line of lines[agent](work, index)) {
          for (const event of parseLine(JSON.stringify(line), state)) {
            if (event.type === 'step') recordAgentStep(steps, event, 0, () => `s${steps.length}`);
          }
          live.update('', [...steps], true);
        }
        if (index === 0) {
          firstRow = live.revealWork('s0') as HTMLDetailsElement | undefined;
          if (!firstRow) throw new Error('Expected step row s0');
          toggle(firstRow, true);
        }
        if (index === 7) expect(groupsOf(live).length).toBe(1);
      });
      expect(steps.length).toBe(WORK.length);
      const labels = [readLabel, 'Mengedit 3 file', 'Menjalankan 3 perintah'];
      expect(labelsOf(live)).toEqual(labels);
      // The row opened before the split is the same element and is still open.
      if (!firstRow) throw new Error('Expected step row s0');
      expect(at(groupsOf(live), 0).contains(firstRow)).toBe(true);
      expect(firstRow.open && at(groupsOf(live), 0).open).toBe(true);
      live.update('Selesai.', [...steps], false, 0);

      const history = createMessageTimeline();
      history.update('Selesai.', steps, false, 0);
      expect(labelsOf(history)).toEqual(labels);
      expect(groupsOf(history).some(group => group.open)).toBe(false);
      for (const view of [live, history]) {
        expect(view.el.querySelectorAll('.work-block').length).toBe(1);
        for (const group of groupsOf(view)) toggle(group, true);
        expect(requireAll(view.el, '.step-item').map(row => row.dataset.stepId)).toEqual(steps.map(step => step.id));
        expect(requireLast(childElements(view.el), 'last child').className).toBe('markdown-host');
        view.cleanup();
      }
    });
  });
}

const step = (id: string, info: StepInfo | undefined, extra: Partial<AgentStep> = {}): AgentStep => (
  { id, kind: info?.command ? 'command' : 'file', title: id, detail: 'x', state: 'done', textOffset: 0, info, ...extra }
);

test('rows on screen stay on screen when the ninth step splits the open list; a closed block starts tidy', () => withDOM(() => {
  const read = Array.from({ length: 4 }, (_, i) => step(`r${i}`, { op: 'read', path: `/${i}` }));
  const edit = Array.from({ length: 5 }, (_, i) => step(`e${i}`, { op: 'edit', path: `/${i}` }));
  const watched = createMessageTimeline();
  watched.update('', [...read, ...edit.slice(0, 4)], true);
  const editRow = watched.revealWork('e0') as HTMLDetailsElement | undefined;
  if (!editRow) throw new Error('Expected step row e0');
  toggle(editRow, true);
  watched.update('', [...read, ...edit], true);
  expect(groupsOf(watched).map(group => group.open)).toEqual([true, true]);
  expect(at(groupsOf(watched), 1).contains(editRow) && editRow.open).toBe(true);
  expect(watched.el.querySelectorAll('.step-item').length).toBe(9);

  const closed = createMessageTimeline();
  closed.update('', [...read, ...edit.slice(0, 4)], true);
  closed.revealWork();
  toggle(requireElement<HTMLDetailsElement>(closed.el, '.work-block'), false);
  closed.update('', [...read, ...edit], true);
  expect(groupsOf(closed).map(group => Boolean(group.open))).toEqual([false, false]);
  watched.cleanup();
  closed.cleanup();
}));

test('short runs stay whole, lone steps join the next activity and boundaries never move as steps arrive', () => {
  const alternating = Array.from({ length: 24 }, (_, i) =>
    step(`s${i}`, i % 2 ? { op: 'command', command: 'bun test' } : { op: 'edit', path: `/${i}` }));
  expect(splitByActivity(alternating.slice(0, 8)).length).toBe(1);
  expect(splitByActivity(alternating).length).toBeLessThanOrEqual(12);
  let previous: string[] = [];
  for (let count = 9; count <= alternating.length; count += 1) {
    const starts = splitByActivity(alternating.slice(0, count)).map(run => run[0].id);
    expect(starts.slice(0, previous.length)).toEqual(previous);
    previous = starts;
  }
  const notes = Array.from({ length: 12 }, (_, i) => (i % 2
    ? step(`n${i}`, undefined, { kind: 'tool', title: 'Run update_steps' }) : step(`n${i}`, { op: 'read', path: `/${i}` })));
  expect(splitByActivity(notes).length).toBe(1);
});

test('only commands that look at files count as reading', () => {
  for (const command of ['cat a.js', "/bin/zsh -lc 'rg -n \"a > b; rm\" src | head -20'", 'cd /p && git diff --stat 2>/dev/null',
    '/bin/zsh -lc "sed -n \'1,80p\' a.js; ls', 'git -C /p log -3', 'find . -name "*.js"']) {
    expect([command, isReadCommand(command)]).toEqual([command, true]);
  }
  for (const command of ['bun test', 'sed -i "" s/a/b/ a.js', 'cat a > b', 'find . -name x -delete', 'git commit -m "x"',
    'ls && rm a', 'echo hai', 'cat <<EOF', 'grep x $(make)']) {
    expect([command, isReadCommand(command)]).toEqual([command, false]);
  }
});
