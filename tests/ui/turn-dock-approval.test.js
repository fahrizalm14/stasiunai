import { expect, test } from 'bun:test';
import { parseLine } from '../../src/core/agents/claude.js';
import { activeTurnPrompt, createTurnDock } from '../../src/ui/turn-dock.js';
import { withDOM } from './dom-fixture.js';

const click = node => node.dispatchEvent(new Event('click'));

function runningChat(approvals) {
  return {
    running: true,
    messages: [
      { id: 'u1', role: 'user', text: 'Hapus cache' },
      { id: 'm1', role: 'assistant', text: '', approvals },
    ],
  };
}

test('a permission request of a running turn is the first prompt above the composer', () => withDOM(async () => {
  const conv = runningChat([{ id: 'r1', tool: 'Write', path: '/tmp/a.md', write: true }]);
  expect(activeTurnPrompt(conv)).toMatchObject({ kind: 'approval', message: { id: 'm1' } });
  conv.messages.push({ id: 'm2', role: 'assistant', question: { status: 'pending', prompt: 'Lanjut?' } });
  expect(activeTurnPrompt(conv)).toMatchObject({ kind: 'approval' });
  expect(activeTurnPrompt({ messages: [{ id: 'm3', role: 'assistant', text: '' }] })).toBeNull();
}));

test('the approval card shows the action and answers allow or deny once for that request', () => withDOM(async () => {
  const calls = [];
  const dock = createTurnDock({
    onAnswerApproval: (...args) => {
      calls.push(args);
      return true;
    },
  });
  const conv = runningChat([
    { id: 'r1', tool: 'Write', path: '/tmp/a.md', write: true },
    { id: 'r2', tool: 'Bash', detail: 'rm -rf cache', write: false },
  ]);
  dock.render(conv);
  expect(dock.el.hidden).toBe(false);
  expect(dock.el.dataset.kind).toBe('approval');
  expect(dock.el.textContent).toContain('Agen ingin mengubah /tmp/a.md lewat Write.');
  expect(dock.el.textContent).toContain('Agen ingin menjalankan perintah rm -rf cache.');
  click(dock.el.querySelectorAll('button').find(node => node.textContent === 'Tolak'));
  expect(calls).toEqual([['m1', 'r1', false]]);
  // The stored request is removed by the turn once accepted; the dock keeps the rest.
  conv.messages[1].approvals = conv.messages[1].approvals.slice(1);
  dock.render(conv);
  expect(dock.el.textContent).not.toContain('/tmp/a.md');
  click(dock.el.querySelectorAll('button').find(node => node.textContent === 'Izinkan'));
  expect(calls.at(-1)).toEqual(['m1', 'r2', true]);
}));

test('Claude turns with a host ask the user; turns without one are denied right away', () => {
  const sent = [];
  const request = {
    type: 'control_request', request_id: 'req-1',
    request: { subtype: 'can_use_tool', type: 'can_use_tool', tool_name: 'Bash', tool_input: { command: 'ls /' } },
  };
  const asked = { interactive: true, respondControl: (...args) => sent.push(args) };
  expect(parseLine(JSON.stringify(request), asked)).toEqual([
    { type: 'approval', id: 'req-1', tool: 'Bash', detail: 'ls /', write: false },
  ]);
  expect(sent).toEqual([]);

  const denied = [];
  expect(parseLine(JSON.stringify(request), { interactive: false, respondControl: (...args) => denied.push(args) })).toEqual([]);
  expect(denied[0][0]).toBe('req-1');
  expect(denied[0][1]).toBe(false);
});
