import { chatNetworkContext, hasChatNetwork, setChatNetwork } from '../../src/ui/chat-network.js';
import { expect, test } from 'bun:test';
import { parseLine } from '../../src/core/agents/claude.js';
import { activeTurnPrompt, createTurnDock } from '../../src/ui/turn-dock.js';
import { applyTurnOutcome, restoreTurnOutcome } from '../../src/ui/turn-outcome.js';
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
    { id: 'r1', tool: 'Write', path: '/tmp/a.md', write: true, detail: 'detail tambahan' },
    { id: 'r2', tool: 'Bash', detail: 'rm -rf cache', write: false },
  ]);
  dock.render(conv);
  expect(dock.el.hidden).toBe(false);
  expect(dock.el.dataset.kind).toBe('approval');
  expect(dock.el.textContent).toContain('Agen ingin mengubah /tmp/a.md lewat Write.');
  expect(dock.el.textContent).toContain('detail tambahan');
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

test('a Plan request without a tool failure offers turn-scoped recovery after reload', () => {
  const context = { agent: 'codex', permission: 'read-only', cwd: '/p', prompt: 'Buat catatan', files: ['/p/input.md'] };
  const text = 'Saya akan membuat catatan.\n\n\x60\x60\x60stasiunai-permission\nauto\n\x60\x60\x60';
  const message = { id: 'm1', role: 'assistant', status: 'done', text };
  const env = { platformKind: 'bridge' };
  const meta = applyTurnOutcome(message, context, env);
  const restored = restoreTurnOutcome({ id: 'm1', role: 'assistant', text }, meta);
  const question = { role: 'assistant', question: { status: 'pending' } };
  expect(activeTurnPrompt({ messages: [question, restored] })).toMatchObject({
    kind: 'blocked', message: { blocked: { actions: ['change-permission'] }, retryContext: context },
  });
  expect(applyTurnOutcome({ status: 'done', text }, { ...context, permission: 'edit' }, env)).toBeNull();
  expect(applyTurnOutcome({ status: 'done', text: text + '\nContoh saja.' }, context, env)).toBeNull();
  expect(applyTurnOutcome({ status: 'done', text: 'Contoh:\n~~~~markdown\n' + text }, context, env)).toBeNull();

  // Capitalized Auto, edit alias, tilde fences, and trailing stasiunai-plan(-document) blocks still trigger recovery.
  for (const variant of [
    'Saya akan membuat catatan.\n\n\x60\x60\x60stasiunai-permission\nAuto\n\x60\x60\x60',
    'Saya akan membuat catatan.\n\n\x60\x60\x60stasiunai-permission\nedit\n\x60\x60\x60',
    'Saya akan membuat catatan.\n\n~~~stasiunai-permission\nauto\n~~~',
    'Saya akan membuat catatan.\n\n\x60\x60\x60stasiunai-permission\nauto\n\x60\x60\x60\n\x60\x60\x60stasiunai-plan\n- [ ] Ubah file\n\x60\x60\x60',
    'Saya akan membuat catatan.\n\n\x60\x60\x60stasiunai-permission\nauto\n\x60\x60\x60\n\x60\x60\x60stasiunai-plan-document\n# Plan\n\x60\x60\x60',
  ]) {
    expect(applyTurnOutcome({ status: 'done', text: variant }, context, env)?.blocked?.actions).toEqual(['change-permission']);
  }

  const superseded = restoreTurnOutcome({ id: 'm1', role: 'assistant', status: 'superseded', text }, meta);
  expect(superseded.blocked.state).toBe('resolved');
  expect(activeTurnPrompt({ messages: [question, superseded] })?.kind).toBe('question');
});

test('the connection card offers the same recovery where an agent supports it', () => withDOM(async root => {
  const approved = [];
  const dock = createTurnDock({ onRecoverNetwork: async (id, scope) => { approved.push([id, scope]); return true; } });
  root.append(dock.el);
  for (const [agent, canRetry] of [['claude', true], ['codex', true], ['agy', true]]) {
    const message = { id: agent, role: 'assistant', status: 'error', error: { message: 'Could not resolve host: example.org' } };
    applyTurnOutcome(message, { agent, permission: 'ask', prompt: 'Periksa jaringan' });
    expect(message.networkIssue).toEqual({ canRetry });
    dock.render({ messages: [message] });
    expect(dock.el.getAttribute('aria-label')).toBe('Koneksi gagal');
    const form = dock.el.querySelector('.network-permission-form');
    expect(Boolean(form)).toBe(canRetry);
    if (form) {
      expect(form.querySelectorAll('button').map(button => button.textContent))
        .toEqual(['Untuk giliran ini', 'Untuk chat ini', 'Tolak']);
      const submitter = agent === 'agy'
        ? form.querySelectorAll('button').find(button => button.textContent === 'Untuk chat ini')
        : form.querySelector('.turn-dock-btn-primary');
      expect(submitter).toBeTruthy();
      form.dispatchEvent(Object.assign(new Event('submit', { cancelable: true }), { submitter }));
      await Promise.resolve();
    }
  }
  expect(approved).toEqual([['claude', undefined], ['codex', undefined], ['agy', 'chat']]);
}));


test('the turn dock denies a network request and the composer pill revokes a chat grant', () => withDOM(root => {
  const conv = {
    activeAgent: 'codex', activePermission: 'ask', cwd: '/work/a',
    messages: [{ id: 'failed', role: 'assistant', status: 'error', networkIssue: { canRetry: true } }],
  };
  const requests = [];
  const dock = createTurnDock({ onRecoverNetwork: async (...args) => { requests.push(args); return true; } });
  root.append(dock.el, dock.networkPill);
  dock.render(conv);
  click(dock.el.querySelectorAll('button').find(button => button.textContent === 'Tolak'));
  expect(dock.el.hidden).toBe(true);
  expect(requests).toEqual([]);
  dock.render(conv);
  expect(dock.el.hidden).toBe(true);

  setChatNetwork(conv, chatNetworkContext(conv));
  dock.render(conv);
  expect(dock.el.hidden).toBe(true);
  expect(dock.networkPill.hidden).toBe(false);
  expect(dock.networkPill.getAttribute('aria-label')).toBe('Jaringan aktif. Cabut izin jaringan chat');
  const other = { ...conv, messages: [] };
  setChatNetwork(other, chatNetworkContext(other));
  dock.render(other);
  click(dock.networkPill);
  expect(dock.networkPill.hidden).toBe(true);
  expect(hasChatNetwork(other)).toBe(false);
  expect(hasChatNetwork(conv)).toBe(true);
  expect(dock.el.hidden).toBe(true);
}));

test('web denials offer network recovery without escalating Plan to Auto', () => {
  for (const [agent, tool] of [['claude', 'WebFetch'], ['claude', 'WebSearch'], ['agy', 'read_url']]) {
    const message = { status: 'done', denials: [{ tool, write: false }] };
    const meta = applyTurnOutcome(message, { agent, permission: 'read-only', prompt: 'Cari' }, { platformKind: 'bridge' });
    expect(meta.blocked).toBeUndefined();
    expect(meta.networkIssue.canRetry).toBe(true);
    expect(meta.denials).toEqual(message.denials);
  }
});

test('network decisions disable duplicate submits and recover from rejection', () => withDOM(async root => {
  let calls = 0;
  const dock = createTurnDock({ onRecoverNetwork: async () => { calls++; return false; } });
  root.append(dock.el);
  dock.render({ messages: [{ id: 'm', role: 'assistant', networkIssue: { canRetry: true } }] });
  const form = dock.el.querySelector('form');
  for (let i = 0; i < 2; i++) form.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(calls).toBe(1);
  expect(form.querySelector('button').disabled).toBe(true);
  await Bun.sleep(0);
  expect(form.querySelector('button').disabled).toBe(false);
  expect(form.querySelector('.turn-dock-status').hidden).toBe(false);
}));

test('a pending question retains its selection when submission returns false', () => withDOM(async root => {
  const dock = createTurnDock({ onAnswerQuestion: async () => false });
  root.append(dock.el);
  dock.render({ messages: [{ id: 'q', role: 'assistant', question: { prompt: 'Pilih', status: 'pending', options: ['A', 'B'] } }] });
  click(dock.el.querySelector('.turn-dock-option'));
  dock.el.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  await Bun.sleep(0);
  expect(dock.el.querySelector('.turn-dock-submit').disabled).toBe(false);
  expect(dock.el.querySelector('.turn-dock-option').getAttribute('aria-pressed')).toBe('true');
}));

test('MCP permission previews show tool arguments while masking nested credentials', () => {
  const [event] = parseLine(JSON.stringify({ type: 'control_request', request_id: 'm1',
    request: { subtype: 'can_use_tool', tool_name: 'mcp__docs__write', input: {
      destination: 'manual', nested: { api_key: 'private' }, url: 'https://name:private@example.org/path?q=private',
    } },
  }), { interactive: true, respondControl() {} });
  expect(event.detail).toContain('manual');
  expect(event.detail).toContain('https://example.org/path');
  expect(event.detail).not.toContain('private');
});
