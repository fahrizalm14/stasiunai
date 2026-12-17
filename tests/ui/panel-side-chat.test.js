import { expect, test } from 'bun:test';
import { withDOM } from './dom-fixture.js';
import { createSideChatTab } from '../../src/ui/panel-side-chat.js';

function makeChat(messages) {
  return { conversationId: 'chat-1', busy: false, messages };
}

test('side chat tab shows a hint when the chat has no side chat yet', () => withDOM(root => {
  const view = document.createElement('div');
  root.append(view);
  const tab = createSideChatTab(view, { onClose() {} });
  tab.render(null);
  expect(view.textContent).toContain('/btw');
  expect(view.querySelector('.side-chat-list')).toBeNull();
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
  const question = items[0].querySelector('.side-chat-text');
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
  const item = view.querySelector('.side-chat-error');
  expect(item.querySelector('.side-chat-text').textContent).toBe('Gagal keras');
  view.querySelector('.side-chat-close').dispatchEvent(new Event('click'));
  expect(closed).toBe(1);
}));
