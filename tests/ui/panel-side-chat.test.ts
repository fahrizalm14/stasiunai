import { expect, test } from 'bun:test';
import { requireElement, withDOM } from './dom-fixture.js';
import { createSideChatTab, type SideChatMessageView, type SideChatView } from '../../src/ui/panel-side-chat.js';

function makeChat(messages: SideChatMessageView[]): SideChatView {
  return { conversationId: 'chat-1', busy: false, messages };
}

/** Plain keydown event; the test DOM has no KeyboardEvent constructor. */
function keyEvent(key: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Event('keydown'), { key }, extra);
}

test('side chat tab shows a hint when the chat has no side chat yet', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const tab = createSideChatTab(view, { onClose() {} });
  tab.render(null);
  expect(view.textContent).toContain('/btw');
  expect(view.querySelector('.side-chat-list')).toBeNull();
  expect(requireElement(view, '.side-chat-close').hidden).toBe(true);
  tab.render(makeChat([]));
  expect(requireElement(view, '.side-chat-close').hidden).toBe(true);
}));

test('side chat tab keeps questions as plain text and renders answers through Markdown', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const tab = createSideChatTab(view, { onClose() {} });
  const chat = makeChat([
    { id: 'q1', role: 'user', text: '<img src=x onerror="boom()">', state: 'done' },
    { id: 'a1', role: 'assistant', text: '**tebal**', state: 'done' },
  ]);
  tab.render(chat);

  const items = view.querySelectorAll('.side-chat-message');
  expect(items).toHaveLength(2);
  const question = requireElement(items[0], '.side-chat-text');
  expect(question.textContent).toBe('<img src=x onerror="boom()">');
  expect(question.querySelector('img')).toBeNull();
  expect(items[1].querySelector('.markdown-host')).not.toBeNull();
}));

test('side chat tab reuses one Markdown view per answer while it streams', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const tab = createSideChatTab(view, { onClose() {} });
  tab.render(makeChat([{ id: 'a1', role: 'assistant', text: 'Satu', state: 'running' }]));
  const first = view.querySelector('.markdown-host');
  tab.render(makeChat([{ id: 'a1', role: 'assistant', text: 'Satu dua', state: 'running' }]));
  expect(view.querySelector('.markdown-host')).toBe(first);
}));

test('side chat tab shows errors as plain text and calls onClose from the close button', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  let closed = 0;
  const tab = createSideChatTab(view, { onClose: () => { closed += 1; } });
  tab.render(makeChat([{ id: 'a1', role: 'assistant', text: 'Gagal keras', state: 'error' }]));
  const item = requireElement(view, '.side-chat-error');
  expect(requireElement(item, '.side-chat-text').textContent).toBe('Gagal keras');
  requireElement(view, '.side-chat-close').dispatchEvent(new Event('click'));
  expect(closed).toBe(1);
}));

test('side chat input sends trimmed text on Enter and keeps Shift+Enter as a newline', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const sent: string[] = [];
  const tab = createSideChatTab(view, { onClose() {}, onSend: text => sent.push(text) });
  tab.render(makeChat([]));
  const input = requireElement(view, '.side-chat-input');
  input.value = '  apa itu?  ';
  input.dispatchEvent(keyEvent('Enter', { shiftKey: true }));
  expect(sent).toEqual([]);
  input.dispatchEvent(keyEvent('Enter'));
  expect(sent).toEqual(['apa itu?']);
  expect(input.value).toBe('');
}));

test('side chat input ignores empty text and does not send while the chat is busy', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const sent: string[] = [];
  const tab = createSideChatTab(view, { onClose() {}, onSend: text => sent.push(text) });
  tab.render(makeChat([]));
  const input = requireElement(view, '.side-chat-input');
  input.value = '   ';
  input.dispatchEvent(keyEvent('Enter'));
  expect(sent).toEqual([]);

  tab.render({ ...makeChat([]), busy: true });
  expect(requireElement(view, '.side-chat-send').disabled).toBe(true);
  input.value = 'tunggu';
  input.dispatchEvent(keyEvent('Enter'));
  expect(sent).toEqual([]);
  expect(input.value).toBe('tunggu');
}));

test('side chat keeps the typed draft when messages re-render while streaming', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const tab = createSideChatTab(view, { onClose() {}, onSend() {} });
  tab.render(makeChat([{ id: 'a1', role: 'assistant', text: 'Satu', state: 'running' }]));
  const input = requireElement(view, '.side-chat-input');
  input.value = 'draf pertanyaan';
  tab.render(makeChat([{ id: 'a1', role: 'assistant', text: 'Satu dua', state: 'running' }]));
  expect(view.querySelector('.side-chat-input')).toBe(input);
  expect(input.value).toBe('draf pertanyaan');
}));

test('side chat tab shows the matching agent label', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const tab = createSideChatTab(view, { onClose() {} });
  tab.render(makeChat([
    { id: 'a1', role: 'assistant', agent: 'claude', text: 'Satu', state: 'done' },
    { id: 'a2', role: 'assistant', agent: 'codex', text: 'Dua', state: 'done' },
    { id: 'a3', role: 'assistant', agent: 'agy', text: 'Tiga', state: 'done' },
  ]));
  const labels = [...view.querySelectorAll('.side-chat-label')].map(node => node.textContent);
  expect(labels).toEqual(['Claude · side chat', 'Codex · side chat', 'Antigravity · side chat']);
}));
