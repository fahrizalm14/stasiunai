import { expect, test } from 'bun:test';
import { toolLabel } from '../../src/core/agents/common.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { createMessageTimeline } from '../../src/ui/message-timeline.js';
import { createWorkBlock } from '../../src/ui/work-block.js';
import { requireAll, requireElement, withDOM } from './dom-fixture.js';
import { agentStep, chatMessage } from './partial-fixtures.js';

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
  const indicator = requireElement(block.el, '.work-block-indicator');
  try {
    expect(indicator.children).toHaveLength(1);
    expect(indicator.querySelector('.work-block-spinner')).toBeNull();
    block.update([], '', true);
    expect(block.el.dataset.state).toBe('running');
    expect(block.el.querySelector('.work-block-spinner')).toBeTruthy();
    expect(indicator.querySelector('.work-block-spinner')).toBeTruthy();
    const duration = requireElement(block.el, '.work-block-duration');
    expect(duration.hidden).toBe(false);
    expect(duration.textContent).toBe('5 dtk');

    block.update([], '', false);
    expect(block.el.dataset.state).toBe('done');
    expect(indicator.querySelector('.work-block-spinner')).toBeNull();
    expect(indicator.children).toHaveLength(1);
    expect(duration.hidden).toBe(true);

    const failed = [agentStep({ id: 'e', kind: 'tool', title: 'Gagal', state: 'error' })];
    block.update(failed, '', false);
    expect(block.el.dataset.state).toBe('error');
  } finally {
    block.cleanup();
  }
}));

test('messages show a subtle timestamp with a full tooltip', () => withDOM(root => {
  const stamp = new Date(2026, 11, 18, 9, 5).getTime();
  const user = createMessageNode(chatMessage({ id: 'u1', role: 'user', text: 'Halo', createdAt: stamp }), { onRetry: () => {} });
  root.append(user.el);
  const userTime = requireElement(user.el, '.msg-time');
  expect(userTime.hidden).toBe(false);
  expect(userTime.textContent).toMatch(/^0?9[.:]05$/);
  expect(userTime.getAttribute('datetime')).toBe(new Date(stamp).toISOString());
  expect(userTime.title).toContain(' · ');
  expect(requireElement(user.el, '.msg-user-meta').querySelector('.msg-copy')).toBeTruthy();

  const assistant = createMessageNode(chatMessage({
    id: 'a1', role: 'assistant', agent: 'claude', text: 'Hai', status: 'done', createdAt: stamp + 60_000,
  }), { onRetry: () => {} });
  root.append(assistant.el);
  const assistantTime = requireElement(assistant.el, '.msg-time');
  expect(assistantTime.hidden).toBe(false);
  expect(assistantTime.textContent).toMatch(/^0?9[.:]06$/);
  expect(requireElement(assistant.el, '.msg-header-side').querySelector('.msg-copy')).toBeTruthy();
  assistant.cleanup?.();
}));

test('user bubbles offer an edit action that returns their text to the composer', () => withDOM(root => {
  const seen: [string, string][] = [];
  const record = createMessageNode(
    chatMessage({ id: 'u1', role: 'user', text: 'Perbaiki ini', createdAt: Date.now() }),
    { onRetry: () => {}, onEditMessage: (text, id) => seen.push([text, id]) },
  );
  root.append(record.el);
  const edit = requireElement(record.el, '.msg-edit');
  expect(edit.getAttribute('aria-label')).toBe('Edit pesan');
  edit.dispatchEvent(new Event('click'));
  expect(seen).toEqual([['Perbaiki ini', 'u1']]);

  const plain = createMessageNode(chatMessage({ id: 'u2', role: 'user', text: 'Halo' }), { onRetry: () => {} });
  expect(plain.el.querySelector('.msg-edit')).toBeNull();
}));

test('step rows carry a kind icon that follows the step operation', () => withDOM(() => {
  const timeline = createMessageTimeline();
  const steps = [
    agentStep({ id: '1', kind: 'file', title: 'Edit', detail: '', state: 'done', textOffset: 0,
      info: { op: 'edit', path: '/repo/a.js' } }),
    agentStep({ id: '2', kind: 'command', title: 'Bash', detail: '', state: 'done', textOffset: 0,
      info: { op: 'command', command: 'bun test' } }),
  ];
  timeline.update('Selesai.', steps, false);
  const work = requireElement(timeline.el, '.work-block');
  work.open = true;
  work.dispatchEvent(new Event('toggle'));
  const rows = requireAll(timeline.el, '.step-item');
  expect(rows).toHaveLength(2);
  const firstIcon = requireElement(rows[0]!, '.step-kind-icon');
  const secondIcon = requireElement(rows[1]!, '.step-kind-icon');
  expect(firstIcon.dataset.icon).toBe('pencil');
  expect(firstIcon.children).toHaveLength(1);
  expect(secondIcon.dataset.icon).toBe('terminal');
  expect(requireElement(rows[0]!, '.step-kind-text').textContent).toBe('Edit');
  timeline.cleanup();
}));
