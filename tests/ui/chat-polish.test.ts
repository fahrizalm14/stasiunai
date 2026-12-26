import { expect, test } from 'bun:test';
import { toolLabel } from '../../src/core/agents/common.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createWorkBlock } from '../../src/ui/work-block.js';
import { withDOM } from './dom-fixture.js';

test('tool names get friendly labels, including MCP tools', () => {
  expect(toolLabel('mcp__server__tool')).toBe('Server · Tool');
  expect(toolLabel('mcp__github__create_issue')).toBe('Github · Create Issue');
  expect(toolLabel('read_file')).toBe('Read');
  expect(toolLabel('run_command')).toBe('Bash');
  expect(toolLabel('WebSearch')).toBe('WebSearch');
  expect(toolLabel('custom_tool')).toBe('custom_tool');
  expect(toolLabel('')).toBe('');
});

test('work block shows a spinner and live elapsed time while running', () => withDOM(() => {
  const block = createWorkBlock({ startedAt: Date.now() - 5_400 });
  const indicator = block.el.querySelector('.work-block-indicator');
  try {
    expect(indicator.children).toHaveLength(1);
    expect(indicator.querySelector('.work-block-spinner')).toBeNull();
    block.update([], '', true);
    expect(block.el.dataset.state).toBe('running');
    expect(block.el.querySelector('.work-block-spinner')).toBeTruthy();
    expect(indicator.querySelector('.work-block-spinner')).toBeTruthy();
    const duration = block.el.querySelector('.work-block-duration');
    expect(duration.hidden).toBe(false);
    expect(duration.textContent).toBe('5 dtk');

    block.update([], '', false);
    expect(block.el.dataset.state).toBe('done');
    expect(indicator.querySelector('.work-block-spinner')).toBeNull();
    expect(indicator.children).toHaveLength(1);
    expect(duration.hidden).toBe(true);

    const failed = [{ id: 'e', kind: 'tool', title: 'Gagal', state: 'error' }];
    block.update(failed, '', false);
    expect(block.el.dataset.state).toBe('error');
  } finally {
    block.cleanup();
  }
}));

test('messages show a subtle timestamp with a full tooltip', () => withDOM(root => {
  const stamp = new Date(2026, 11, 18, 9, 5).getTime();
  const user = createMessageNode({ id: 'u1', role: 'user', text: 'Halo', createdAt: stamp }, {});
  root.append(user.el);
  const userTime = user.el.querySelector('.msg-time');
  expect(userTime.hidden).toBe(false);
  expect(userTime.textContent).toMatch(/^0?9[.:]05$/);
  expect(userTime.getAttribute('datetime')).toBe(new Date(stamp).toISOString());
  expect(userTime.title).toContain(' · ');
  expect(user.el.querySelector('.msg-user-meta').querySelector('.msg-copy')).toBeTruthy();

  const assistant = createMessageNode({
    id: 'a1', role: 'assistant', agent: 'claude', text: 'Hai', status: 'done', createdAt: stamp + 60_000,
  }, {});
  root.append(assistant.el);
  const assistantTime = assistant.el.querySelector('.msg-time');
  expect(assistantTime.hidden).toBe(false);
  expect(assistantTime.textContent).toMatch(/^0?9[.:]06$/);
  expect(assistant.el.querySelector('.msg-header-side').querySelector('.msg-copy')).toBeTruthy();
  assistant.cleanup();
}));

test('user bubbles offer an edit action that returns their text to the composer', () => withDOM(root => {
  const seen = [];
  const record = createMessageNode(
    { id: 'u1', role: 'user', text: 'Perbaiki ini', createdAt: Date.now() },
    { onEditMessage: (text, id) => seen.push([text, id]) },
  );
  root.append(record.el);
  const edit = record.el.querySelector('.msg-edit');
  expect(edit.getAttribute('aria-label')).toBe('Edit pesan');
  edit.dispatchEvent(new Event('click'));
  expect(seen).toEqual([['Perbaiki ini', 'u1']]);

  const plain = createMessageNode({ id: 'u2', role: 'user', text: 'Halo' }, {});
  expect(plain.el.querySelector('.msg-edit')).toBeNull();
}));

test('step rows carry a kind icon that follows the step operation', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const steps = [
    { id: '1', kind: 'file', title: 'Edit', detail: '', state: 'done', textOffset: 0,
      info: { op: 'edit', path: '/repo/a.js' } },
    { id: '2', kind: 'command', title: 'Bash', detail: '', state: 'done', textOffset: 0,
      info: { op: 'command', command: 'bun test' } },
  ];
  timeline.update('Selesai.', steps, false);
  const work = timeline.el.querySelector('.work-block');
  work.open = true;
  work.dispatchEvent(new Event('toggle'));
  const rows = timeline.el.querySelectorAll('.step-item');
  expect(rows).toHaveLength(2);
  const firstIcon = rows[0].querySelector('.step-kind-icon');
  const secondIcon = rows[1].querySelector('.step-kind-icon');
  expect(firstIcon.dataset.icon).toBe('pencil');
  expect(firstIcon.children).toHaveLength(1);
  expect(secondIcon.dataset.icon).toBe('terminal');
  expect(rows[0].querySelector('.step-kind-text').textContent).toBe('Edit');
  timeline.cleanup();
}));
