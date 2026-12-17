import { expect, test } from 'bun:test';
import { sidebarConversationStatus } from '../../src/ui/task-panel.js';

const queue = { queued: () => [], hasQuestion: () => false, interruptedFor: () => [], holdReason: () => null };

test('a pending permission request shows the approval tone even while the turn runs', () => {
  const pending = {
    id: 'c1', running: true, activeAgent: 'claude',
    messages: [{ role: 'assistant', agent: 'claude', approvals: [{ id: 'r1', tool: 'Bash' }] }],
  };
  expect(sidebarConversationStatus(pending, queue)).toMatchObject({ tone: 'approval', label: 'Butuh izin' });

  const answered = { ...pending, messages: [{ role: 'assistant', agent: 'claude', approvals: [] }] };
  expect(sidebarConversationStatus(answered, queue)).toMatchObject({ tone: 'running' });
});
