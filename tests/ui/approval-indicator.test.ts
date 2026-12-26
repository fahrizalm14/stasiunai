import { expect, test } from 'bun:test';
import { sidebarConversationStatus, type TaskQueue } from '../../src/ui/task-panel.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { startBridge } from '../../dev/bridge.js';
import { memoryTransport } from '../agents/bridge-transport.js';
import { enter, requireAll, requireElement, requireItem, waitFor, withDOM } from './dom-fixture.js';
import { importModule } from './import-module.js';
import { conversationFixture, partial } from './partial-fixtures.js';

const queue = partial<TaskQueue>({ queued: () => [], hasQuestion: () => false, interruptedFor: () => [], holdReason: () => '' });

test('a pending permission request shows the approval tone even while the turn runs', () => {
  const pending = conversationFixture({
    id: 'c1', running: true, activeAgent: 'claude',
    messages: [{ role: 'assistant', agent: 'claude', approvals: [{ id: 'r1', tool: 'Bash', write: false }] }],
  });
  expect(sidebarConversationStatus(pending, queue)).toMatchObject({ tone: 'approval', label: 'Butuh izin' });

  const answered = conversationFixture({ ...pending, messages: [{ role: 'assistant', agent: 'claude', approvals: [] }] });
  expect(sidebarConversationStatus(answered, queue)).toMatchObject({ tone: 'running' });
});

test('the app flags a background chat during streaming and clears the permission after denial', async () => {
  const platform = createFakePlatform({ delay: 0 });
  const spawn = platform.proc.spawn;
  const writes: Record<string, unknown>[] = [];
  let emit: ((record: Record<string, unknown>) => void) | undefined;
  platform.proc.spawn = (cmd, args) => {
    // The model probe falls back to the static list; only the turn process is scripted here.
    if (!cmd.endsWith('/claude') || args.includes('--no-session-persistence')) return spawn(cmd, args);
    const exits: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
    return {
      pid: Promise.resolve(1),
      onOutput(channel, listener) {
        if (channel === 'stdout') emit = record => listener(JSON.stringify(record) + '\n');
      },
      onExit(listener) { exits.push(listener); }, onError() {},
      async write(data) {
        const record = JSON.parse(data) as Record<string, unknown>;
        writes.push(record);
        if (record.type === 'user') emit?.({ type: 'system', subtype: 'init', session_id: 's' });
        else emit?.({ type: 'result', subtype: 'success', result: 'Selesai', usage: {
          input_tokens: 33000, output_tokens: 7, iterations: [{ input_tokens: 12000 }],
        } });
      },
      async end() { for (const exit of exits) exit(0, null); },
      async kill() { for (const exit of exits) exit(null, 'SIGINT'); },
    };
  };
  const transport = memoryTransport();
  const { server, url } = await startBridge({ platform, serve: transport.serve });
  try {
    await withDOM(async root => {
      await importModule<unknown>('../../src/app.js?background-permission');
      const click = (el: EventTarget) => el.dispatchEvent(new Event('click'));
      const input = requireElement(root, '.composer-textarea');
      await waitFor(() => requireElement(root, '.pill-model').textContent, 'SonnetSedang');
      click(requireElement(root, '.pill-permission'));
      click(requireItem(requireAll(root, '.popover-item'), btn => (btn.textContent ?? '').includes('Tanya'), 'Tanya'));
      input.value = 'Cek folder';
      enter(input);
      await waitFor(() => writes.length, 1);
      click(requireElement(root, '.btn-new-chat'));
      await waitFor(() => root.querySelector('.msg-row-assistant') === null, true);
      emit?.({ type: 'control_request', request_id: 'r', request: {
        subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'pwd' },
      } });
      await waitFor(() => root.querySelector('.conv-status')?.dataset.tone, 'approval');
      expect(requireElement(root, '.turn-dock').hidden).toBe(true);
      click(requireElement(root, '.conv-item'));
      await waitFor(() => requireElement(root, '.turn-dock').hidden, false);
      const dock = requireElement(root, '.turn-dock');
      expect(dock.textContent).toContain('pwd');
      click(requireItem(requireAll(dock, 'button'), btn => btn.textContent === 'Tolak', 'Tolak'));
      await waitFor(() => writes.length, 2);
      expect(writes[1]?.response).toMatchObject({ subtype: 'success', request_id: 'r', response: { behavior: 'deny' } });
      await waitFor(() => requireElement(root, '.context-meter-btn').textContent, '12K');
      expect(requireElement(root, '.conv-status').hidden).toBe(true);
      expect(dock.hidden).toBe(true);
    }, { location: new URL(url), WebSocket: transport.WebSocket });
  } finally { server.stop(); }
});
