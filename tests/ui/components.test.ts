import { openNotificationChat } from '../../src/ui/notification-click.js';
import { expect, test } from 'bun:test';
import { createComposer } from '../../src/ui/composer.js';
import { createMessageNode, type MessageNodeHandlers } from '../../src/ui/message-node.js';
import { activeSessionContext, createContextMeter, formatCompactTokens } from '../../src/ui/context-meter.js';
import { createMessagesView } from '../../src/ui/messages.js';
import { createStore, type ChatMessage } from '../../src/ui/state.js';
import type { MessageQuestion } from '../../src/ui/turn-outcome.js';
import { mapStoredMessage } from '../../src/ui/stored-chat.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { PLAN_PERMISSION_INSTRUCTION } from '../../src/core/permission-block.js';
import { startBridge } from '../../dev/bridge.js';
import { memoryTransport } from '../agents/bridge-transport.js';

import { childElements, enter, requireAll, requireElement, requireItem, requireLast, type TestElement, waitFor, withDOM } from './dom-fixture.js';
import { importModule } from './import-module.js';

type BridgeServe = NonNullable<NonNullable<Parameters<typeof startBridge>[0]>['serve']>;
import { agentStep, chatMessage, conversationFixture, recordedStep, storedRow, usageFixture } from './partial-fixtures.js';

test('composer is disabled while loading and preserves a draft until send is accepted', () => withDOM(root => {
  const store = createStore();
  const conv = store.getActiveConversation();
  const sent: string[] = [];
  let accept = false;
  const composer = createComposer(root, { onStop() {}, onSend(text) { sent.push(text); return accept; } });
  const send = requireElement<TestElement & HTMLButtonElement>(root, '.btn-send');
  const textarea = requireElement(root, '.composer-textarea');
  composer.render(store.state, conv);
  expect(textarea.disabled).toBe(true);
  expect(send.disabled).toBe(true);

  store.state.platformMode = 'desktop';
  store.state.accessState = 'prompt';
  composer.render(store.state, conv);
  textarea.value = 'keep the draft';
  enter(textarea);
  expect(sent).toEqual([]);
  expect(textarea.value).toBe('keep the draft');

  store.state.accessState = 'granted';
  store.state.loadingModels.claude = true;
  composer.render(store.state, conv);
  enter(textarea);
  expect(sent).toEqual([]);
  expect(send.disabled).toBe(true);

  store.state.loadingModels.claude = false;
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  conv.activeModel = 'sonnet';
  composer.render(store.state, conv);
  enter(textarea);
  expect(textarea.value).toBe('keep the draft');
  accept = true;
  textarea.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter', repeat: true }));
  expect(textarea.value).toBe('keep the draft');
  enter(textarea);
  expect(textarea.value).toBe('');
  expect(sent).toEqual(['keep the draft', 'keep the draft']);

  conv.activeModel = '';
  store.state.modelsByAgent.claude = [];
  store.state.modelErrors.claude = true;
  composer.render(store.state, conv);
  const modelPill = requireElement(root, '.pill-model');
  expect(modelPill.textContent).toContain('Gagal memuat model');
  modelPill.dispatchEvent(new Event('click'));
  const status = requireElement(root, '.popover-status');
  expect(status.textContent).toContain('Daftar model gagal dimuat');
  expect(send.disabled).toBe(true);
}));

test('the demo permission picker offers Tanya only for Claude', () => withDOM(root => {
  const store = createStore();
  store.state.platformMode = 'demo';
  const conv = store.getActiveConversation();
  conv.activePermission = 'ask';
  conv.permissionOverride = true;
  const composer = createComposer(root, { onStop() {}, onSend: () => true });
  const pill = requireElement(root, '.pill-permission');

  for (const agent of ['claude', 'codex', 'agy', 'claude'] as const) {
    conv.activeAgent = agent;
    composer.render(store.state, conv);
    expect(pill.textContent).toBe(agent === 'claude' ? 'Tanya' : 'Terbatas');
    pill.dispatchEvent(new Event('click'));
    const labels = requireAll(root, '.popover-item-label').map(item => item.textContent);
    expect(labels).toContain('Plan');
    expect(labels).toContain('Auto');
    expect(labels.includes('Tanya')).toBe(agent === 'claude');
    expect(conv.activePermission).toBe('ask');
    const plan = requireItem(requireAll(root, '.popover-item'), item => item.textContent?.startsWith('Plan') === true, 'Plan popover item');
    plan.dispatchEvent(new Event('click'));
  }
}));

test('a prepared prompt is added below the typed draft once', () => withDOM(root => {
  const store = createStore();
  store.state.platformMode = 'demo';
  const composer = createComposer(root, { onStop() {}, onSend: () => true });
  const textarea = requireElement(root, '.composer-textarea');
  (textarea as unknown as HTMLTextAreaElement).setSelectionRange ??= () => {};
  composer.render(store.state, store.getActiveConversation());
  textarea.value = 'Catatan saya';
  composer.editText('Kerjakan #7', { keepDraft: true });
  composer.editText('Kerjakan #7', { keepDraft: true });
  expect(textarea.value).toBe('Catatan saya\n\nKerjakan #7');
  composer.editText('Ganti');
  expect(textarea.value).toBe('Ganti');
}));

test('the same composer input keeps its draft and focus through the first message', () => withDOM(root => {
  const store = createStore();
  store.state.platformMode = 'demo';
  const conv = store.getActiveConversation();
  const composer = createComposer(root, { onStop() {}, onSend: () => true });
  const textarea = requireElement(root, '.composer-textarea');

  composer.render(store.state, conv);
  const header = requireElement<HTMLElement>(root, '.composer-start-header');
  const card = requireElement<HTMLElement>(root, '.composer-card');
  const send = requireElement<TestElement & HTMLButtonElement>(root, '.btn-send');
  expect(header.hidden).toBe(false);
  expect(header.textContent).toBe('Mau mengerjakan apa?');
  expect(card.querySelector('.composer-dock-slot')).toBe(composer.dockSlot);
  expect(card.querySelector('.composer-context')).toBe(composer.pillSlot);
  expect(send.disabled).toBe(true);
  textarea.focus();
  textarea.value = 'Draf pertama';
  textarea.dispatchEvent(new Event('input'));

  conv.id = 'saved-chat';
  conv.persisted = true;
  composer.render(store.state, conv);
  expect(header.hidden).toBe(false);
  conv.messages.push(chatMessage({ id: 'first', role: 'user', text: 'Pesan pertama', createdAt: 1 }));
  composer.render(store.state, conv);
  expect(header.hidden).toBe(true);
  expect(root.querySelector('.composer-textarea')).toBe(textarea);
  expect(document.activeElement).toBe(textarea);

  const draft = store.addConversation();
  composer.render(store.state, draft);
  expect(textarea.value).toBe('');
  composer.render(store.state, conv);
  expect(textarea.value).toBe('Draf pertama');
}));

test('permission is requested only when the permission button is clicked', () => withDOM(async root => {
  const { createPermissionBanner } = await import('../../src/ui/gate.js');
  let requested = 0;
  const banner = createPermissionBanner(root, { onRequestAccess: async () => { requested++; } });
  banner.render('desktop', 'prompt');
  expect(requested).toBe(0);
  requireElement(root, '.btn-permission').dispatchEvent(new Event('click'));
  expect(requested).toBe(1);
}));

test('successful messages hide the retry box and only show actionable quota warnings', () => withDOM(async root => {
  const store = createStore();
  const conv = store.getActiveConversation();
  const usageLimit: NonNullable<ChatMessage['limit']> = { status: 'allowed', utilization: 0.15 };
  const msg: ChatMessage = { id: 'm', role: 'assistant', agent: 'claude', text: 'pong', status: 'done', createdAt: 1,
    limit: usageLimit };
  conv.messages.push(msg);
  const view = createMessagesView(root, { onRetry() {} });
  view.render(conv);
  const error = requireElement(root, '.msg-error-box');
  const limit = requireElement(root, '.msg-limit-box');
  expect(error.hidden).toBe(true);
  expect(limit.hidden).toBe(true);
  const css = await Bun.file(new URL('../../styles/controls.css', import.meta.url)).text();
  expect(css).toMatch(/\.msg-error-box\[hidden\][^{]*\{\s*display:\s*none\s*;/);
  usageLimit.utilization = 0.8;
  view.render(conv);
  expect(limit.hidden).toBe(false);
  msg.limit = { status: 'rejected', utilization: 0.15 };
  msg.error = { message: 'Denied' };
  view.render(conv);
  expect(limit.hidden).toBe(false);
  expect(error.hidden).toBe(false);
  msg.error = null;
  view.render(conv);
  expect(error.hidden).toBe(true);
}));

test('error callouts show the code as a badge and keep retry actions grouped', () => withDOM(root => {
  const conv = createStore().getActiveConversation();
  const msg: ChatMessage = {
    id: 'failed', role: 'assistant', agent: 'claude', text: '', status: 'error', createdAt: 1,
    error: { code: 'rate_limit', message: 'Terlalu banyak permintaan.' },
    retryContext: { agent: 'claude', prompt: 'halo', cwd: '/work' },
  };
  conv.messages.push(msg);
  const view = createMessagesView(root, { onRetry() {} });
  view.render(conv);
  const box = requireElement(root, '.msg-error-box');
  const code = requireElement(root, '.msg-error-code');
  const text = requireElement(root, '.msg-error-text');
  expect(box.hidden).toBe(false);
  expect(root.querySelector('.msg-error-body')).toBeTruthy();
  expect(code.hidden).toBe(false);
  expect(code.textContent).toBe('rate_limit');
  expect(text.textContent).toBe('Terlalu banyak permintaan.');
  expect(text.textContent).not.toContain('[rate_limit]');
  expect(requireElement(root, '.msg-error-actions').querySelectorAll('button').length).toBe(4);

  msg.error = { message: 'Tanpa kode.' };
  view.render(conv);
  expect(code.hidden).toBe(true);
  expect(code.textContent).toBe('');
  expect(text.textContent).toBe('Tanpa kode.');
}));

test('a pending question leaves a transcript marker while the dock owns the form', () => withDOM(root => {
  const store = createStore();
  const conv = store.getActiveConversation();
  const msg: ChatMessage = { id: 'q', role: 'assistant', agent: 'claude', text: '', status: 'done', createdAt: 1,
    question: { id: 'q1', prompt: 'Warna?', options: ['Merah'], status: 'pending' } };
  conv.messages.push(msg);
  const view = createMessagesView(root, { onRetry() {} });
  view.render(conv);
  const note = requireElement(root, '.msg-question-note');
  expect(note.hidden).toBe(false);
  expect(requireElement(note, '.msg-question-note-label').textContent).toBe('Butuh jawaban');
  expect(requireElement(note, '.msg-question-note-text').textContent).toBe('Warna?');
  // The inline card waits until the question is answered; the dock is the only form.
  expect(requireElement(root, '.question-card').hidden).toBe(true);

  // src gap: MessageQuestion has no `answer` field in state.ts, but the UI reads it at runtime.
  msg.question = { ...msg.question, status: 'answered', answer: 'Merah' } as MessageQuestion;
  view.render(conv);
  expect(requireElement(root, '.msg-question-note').hidden).toBe(true);
  expect(requireElement(root, '.question-card').hidden).toBe(false);
}));

test('metadata-only updates leave the rendered text of an earlier reply in place', () => withDOM(root => {
  const conv = createStore().getActiveConversation();
  const first: ChatMessage = { id: 'first', role: 'assistant', agent: 'codex', text: 'SPEC.md, STAGES.md, cli-protocols.md.', createdAt: 1 };
  conv.messages.push(first);
  const view = createMessagesView(root, { onRetry() {} });
  view.render(conv);
  const host = requireElement(root, '.markdown-host');

  conv.messages[0] = { id: first.id, role: first.role, agent: first.agent, status: 'done', usage: { outputTokens: 10 }, createdAt: first.createdAt };
  conv.messages.push(chatMessage({ id: 'second', role: 'assistant', agent: 'codex', text: '4721', createdAt: 2 }));
  view.render(conv);

  expect(host.shadowRoot?.querySelector('.plain-fallback')?.textContent).toBe(first.text);
  expect(requireElement(root, '.msg-usage').hidden).toBe(false);
}));

test('an uploaded image stays in the user bubble above AI thinking and the streamed reply', () => withDOM(async root => {
  const conv = createStore().getActiveConversation();
  const path = '/home/dev/.stasiunai/uploads/batch/example.png';
  const second = '/home/dev/.stasiunai/uploads/batch/detail.png';
  const third = '/home/dev/.stasiunai/uploads/batch/result.png';
  const image = Promise.withResolvers<string>();
  const opened: string[] = [];
  const view = createMessagesView(root, {
    onRetry() {},
    loadImage: () => image.promise,
    onOpenImage: value => opened.push(value),
  });
  const reply: ChatMessage = { id: 'reply', role: 'assistant', agent: 'claude', status: 'streaming', text: '', createdAt: 2 };
  conv.messages.push(reply);
  view.render(conv);
  const assistant = requireElement(root, '.msg-row-assistant');

  conv.messages.unshift({
    id: 'upload', role: 'user', createdAt: 0,
    text: `Cek gambar ini.\n\nLampiran: ${path}\nLampiran: ${second}\nLampiran: ${third}`,
  });
  view.render(conv);
  const list = requireElement(root, '.messages-inner');
  const sent = requireElement(root, '.msg-row-user');
  const bubble = requireElement(sent, '.msg-bubble-user');
  const button = requireElement(bubble, '.msg-image-card');
  try {
    expect(Array.from(list.children)).toEqual([sent, assistant]);
    expect(requireElement(bubble, '.msg-images').querySelectorAll('.msg-image-card')).toHaveLength(3);
    expect(requireElement(bubble, '.msg-user-text').textContent).toBe('Cek gambar ini.');
    const badge = requireElement(assistant, '.msg-status-badge');
    expect(badge.textContent).toBe('Menjalankan');
    image.resolve('data:image/png;base64,iVBORw0KGgo=');
    await image.promise;
    expect(requireElement<HTMLImageElement>(button, 'img').src).toStartWith('data:image/png;base64,');
    button.dispatchEvent(new Event('click'));
    expect(opened).toEqual([path]);

    reply.text = 'Gambarnya sudah saya lihat.';
    view.updateMessage(reply);
    expect(badge.textContent).toBe('Menjalankan');
    expect(requireElement<HTMLElement>(assistant, '.markdown-host').shadowRoot?.querySelector('.plain-fallback')?.textContent).toBe(reply.text);
    expect(Array.from(list.children)).toEqual([sent, assistant]);

    conv.messages.push(chatMessage({ id: 'newest-upload', role: 'user', text: `Lampiran: ${path}` }));
    view.render(conv);
    const latest = requireLast(childElements(list), 'last message row');
    expect(requireElement(latest, '.msg-bubble-user').querySelector('.msg-image-card')).toBeTruthy();
    expect(latest.querySelector('.msg-user-text')).toBeNull();
  } finally {
    view.updateMessage({ ...reply, status: 'done' });
  }
}));

test('chat follows the bottom and offers a jump for unseen messages and streamed text', () => {
  let onResize: (() => void) | undefined;
  let observed: Element | undefined;
  class MockResizeObserver {
    constructor(callback: () => void) { onResize = callback; }
    observe(element: Element) { observed = element; }
  }
  const resize = () => {
    if (!onResize) throw new Error('ResizeObserver callback was not registered');
    onResize();
  };

  return withDOM(root => {
    const store = createStore();
    const conv = store.getActiveConversation();
    conv.loaded = false;
    const view = createMessagesView(root, { onRetry() {} });
    view.render(conv);
    expect(observed).toBe(requireElement(root, '.messages-inner'));
    const scroller = requireElement(root, '.messages-scroll');
    const jump = requireElement(root, '.messages-jump');

    Object.assign(scroller, { clientHeight: 250, scrollHeight: 900, scrollTop: 0 });
    scroller.dispatchEvent(new Event('scroll'));
    conv.loaded = true;
    conv.messages.push(chatMessage({ id: 'reply', role: 'assistant', agent: 'claude', text: 'Halo', status: 'done' }));
    view.render(conv);
    expect(scroller.scrollTop).toBe(900);
    expect(jump.hidden).toBe(true);

    scroller.scrollTop = 650;
    scroller.dispatchEvent(new Event('scroll'));
    Object.assign(scroller, { scrollHeight: 1050 });
    resize();
    expect(scroller.scrollTop).toBe(1050);
    expect(jump.hidden).toBe(true);

    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event('scroll'));
    Object.assign(scroller, { scrollHeight: 1300 });
    resize();
    expect(scroller.scrollTop).toBe(100);
    expect(jump.hidden).toBe(false);

    const latest = chatMessage({ id: 'latest', role: 'assistant', text: 'Pesan baru', status: 'streaming' });
    conv.messages.push(latest);
    view.render(conv);
    expect(scroller.scrollTop).toBe(100);
    expect(jump.hidden).toBe(false);
    jump.dispatchEvent(new Event('click'));
    expect(scroller.scrollTop).toBe(1300);
    expect(jump.hidden).toBe(true);
    expect(document.activeElement).toBe(scroller);

    view.updateMessage({ ...latest, text: 'Pesan sudah terlihat' });
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event('scroll'));
    expect(jump.hidden).toBe(false);
    view.updateMessage({ ...latest, text: 'Pesan sudah terlihat', activity: 'working' });
    expect(jump.hidden).toBe(false);
    view.updateMessage({ ...latest, text: 'Pesan baru disambung' });
    expect(jump.hidden).toBe(false);
    scroller.scrollTop = 1050;
    scroller.dispatchEvent(new Event('scroll'));
    expect(jump.hidden).toBe(true);

    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event('scroll'));
    view.updateMessage({ ...latest, text: 'Pesan baru disambung lagi' });
    expect(jump.hidden).toBe(false);
    view.render(store.addConversation());
    expect(jump.hidden).toBe(true);
  }, { ResizeObserver: MockResizeObserver });
});

test('short upward scroll pauses streaming and survives a round trip between chats', () => withDOM(root => {
  const store = createStore();
  const first = store.getActiveConversation();
  first.loaded = true;
  const reply = chatMessage({ id: 'reply', role: 'assistant', agent: 'claude', text: 'Halo', status: 'streaming' });
  first.messages.push(reply);
  const view = createMessagesView(root, { onRetry() {} });
  const scroll = requireElement(root, '.messages-scroll');
  Object.assign(scroll, { clientHeight: 300, scrollHeight: 900 });
  view.render(first);
  scroll.scrollTop = 560;
  scroll.dispatchEvent(new Event('scroll'));
  reply.text += ' dunia';
  view.updateMessage(reply);
  expect(scroll.scrollTop).toBe(560);
  const second = store.addConversation();
  second.loaded = true;
  Object.assign(scroll, { clientHeight: 0, scrollTop: 0 });
  scroll.dispatchEvent(new Event('scroll'));
  view.render(second);
  Object.assign(scroll, { clientHeight: 300 });
  expect(requireElement(root, '.messages-jump').hidden).toBe(true);
  first.loaded = false;
  first.messages = [];
  view.render(first);
  first.messages = [{ ...reply, id: 'stored-reply' }];
  first.loaded = true;
  view.render(first);
  expect(scroll.scrollTop).toBe(560);
  expect(requireElement(root, '.messages-jump-label').textContent).toBe('Pesan terbaru');
  requireElement(root, '.messages-jump').dispatchEvent(new Event('click'));
  view.render(second);
  view.render(first);
  expect(scroll.scrollTop).toBe(900);
}));

test('the jump button counts new messages and updates while scrolled away', () => withDOM(root => {
  const conv = createStore().getActiveConversation();
  conv.loaded = true;
  conv.messages.push(chatMessage({ id: 'm1', role: 'assistant', agent: 'claude', text: 'Halo', status: 'done' }));
  const view = createMessagesView(root, { onRetry() {} });
  view.render(conv);
  const scroller = requireElement(root, '.messages-scroll');
  const jump = requireElement(root, '.messages-jump');
  const label = requireElement(root, '.messages-jump-label');

  Object.assign(scroller, { clientHeight: 250, scrollHeight: 900, scrollTop: 100 });
  scroller.dispatchEvent(new Event('scroll'));
  expect(jump.hidden).toBe(false);
  expect(label.textContent).toBe('Pesan terbaru');

  conv.messages.push(chatMessage({ id: 'm2', role: 'assistant', agent: 'claude', text: 'Dua', status: 'done' }));
  view.render(conv);
  expect(jump.hidden).toBe(false);
  expect(label.textContent).toBe('1 pesan baru');

  conv.messages.push(chatMessage({ id: 'm3', role: 'assistant', agent: 'claude', text: 'Tiga', status: 'done' }));
  view.render(conv);
  expect(label.textContent).toBe('2 pesan baru');
  const badge = requireElement(root, '.messages-jump-count');
  expect(badge.hidden).toBe(false);
  expect(badge.textContent).toBe('2');
  expect(jump.getAttribute('aria-label')).toBe('Pesan terbaru, 2 pesan baru');

  jump.dispatchEvent(new Event('click'));
  expect(jump.hidden).toBe(true);
  expect(badge.hidden).toBe(true);
  expect(jump.getAttribute('aria-label')).toBe('Pesan terbaru');

  scroller.scrollTop = 100;
  scroller.dispatchEvent(new Event('scroll'));
  view.updateMessage(chatMessage({ ...requireLast(conv.messages, 'last message'), text: 'Tiga diperbarui' }));
  expect(jump.hidden).toBe(false);
  expect(label.textContent).toBe('1 pembaruan');

  scroller.scrollTop = scroller.scrollHeight;
  scroller.dispatchEvent(new Event('scroll'));
  scroller.scrollTop = 100;
  scroller.dispatchEvent(new Event('scroll'));
  conv.messages.push(chatMessage({ id: 'm4', role: 'assistant', agent: 'claude', text: 'Empat', status: 'done' }));
  view.render(conv);
  expect(label.textContent).toBe('1 pesan baru');
}));

test('jump follows a growing reply, respects reduced motion and yields to navigation', () => {
  let frame: FrameRequestCallback | undefined;
  const callFrame = (time: number) => {
    if (!frame) throw new Error('No animation frame is queued');
    frame(time);
  };
  let reduced = false;
  return withDOM(root => {
    const store = createStore();
    const conv = store.getActiveConversation();
    conv.loaded = true;
    const view = createMessagesView(root, { onRetry() {} });
    view.render(conv);
    const scroll = requireElement(root, '.messages-scroll');
    const jump = requireElement(root, '.messages-jump');
    function startJump() {
      Object.assign(scroll, { clientHeight: 300, scrollHeight: 900, scrollTop: 0 });
      scroll.dispatchEvent(new Event('scroll'));
      jump.dispatchEvent(new Event('click'));
    }
    startJump();
    expect(jump.className).toContain('is-jumping');
    callFrame(0);
    callFrame(130);
    expect(scroll.scrollTop).toBeGreaterThan(0);
    expect(scroll.scrollTop).toBeLessThan(600);
    Object.assign(scroll, { scrollHeight: 1100 });
    callFrame(260);
    expect(jump.className).not.toContain('is-jumping');
    expect(scroll.scrollTop).toBe(1100);
    expect(jump.hidden).toBe(true);

    startJump();
    scroll.dispatchEvent(new Event('wheel'));
    expect(jump.className).not.toContain('is-jumping');
    expect(frame).toBeUndefined();
    startJump();
    view.render(store.addConversation());
    expect(frame).toBeUndefined();

    view.render(conv);
    reduced = true;
    startJump();
    expect(frame).toBeUndefined();
    expect(scroll.scrollTop).toBe(900);
  }, {
    matchMedia: (query: string) => ({ matches: !reduced && query.includes('no-preference') }),
    requestAnimationFrame(callback: FrameRequestCallback) { frame = callback; return 1; },
    cancelAnimationFrame() { frame = undefined; },
  });
});

test('failed bridge startup keeps the app disabled and shows an error instead of starting a demo', () => {
  const connecting = Promise.withResolvers<{ socket: RejectedSocket; url: URL }>();
  class RejectedSocket extends EventTarget {
    closed = false;
    constructor(url: URL) { super(); connecting.resolve({ socket: this, url }); }
    close() { if (!this.closed) this.reject(); }
    reject() { this.closed = true; this.dispatchEvent(new Event('close')); }
  }
  return withDOM(async root => {
    await import('../../src/app.js');
    const { socket, url } = await connecting.promise;
    expect(url.hostname).toBe('127.0.0.1');
    const status = requireElement(root, '.permission-banner');
    const send = requireElement<TestElement & HTMLButtonElement>(root, '.btn-send');
    expect(requireElement(root, '.opening-screen-status').textContent).toContain('Menyiapkan');
    expect(send.disabled).toBe(true);
    socket.reject();
    await Bun.sleep(0);
    expect(root.querySelector('.opening-screen')).toBeNull();
    expect(status.textContent).toContain('Gagal terhubung ke bridge');
    expect(send.disabled).toBe(true);
    expect(requireElement(root, '.mode-badge').hidden).toBe(true);
  }, { location: new URL('http://127.0.0.1:12345/?token=invalid'), WebSocket: RejectedSocket });
});

test('bridge Codex keeps both replies, sends composer choices and resumes with a model warning', async () => {
  const firstPrompt = 'Ingat angka 4721. Sebutkan 3 nama file di folder docs secara singkat.';
  const secondPrompt = 'Angka berapa yang tadi saya minta diingat? Jawab angkanya saja.';
  const comment = 'Saya ingat angka 4721.';
  const answer = 'SPEC.md, STAGES.md, dan reference/cli-protocols.md.';
  const warning = 'This session was recorded with model `gpt-6.2-sol` but is resuming with `gpt-6.1-terra`.';
  const records = (items: unknown[], diagnostic?: string) => [
    { type: 'thread.started', thread_id: 'codex-history' },
    { type: 'turn.started' },
    ...(diagnostic ? [{ type: 'error', message: diagnostic }] : []),
    ...items.map(item => ({ type: 'item.completed', item })),
    { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 4 } },
  ].map(record => JSON.stringify(record)).join('\n');
  const configRead = Promise.withResolvers<string>();
  const calls: string[][] = [];
  const models = ['codex-auto-review', 'gpt-6.1-terra', 'gpt-6.2-sol'].map(slug => ({
    slug, supported_reasoning_levels: ['low', 'medium'],
  }));
  const platform = createFakePlatform({
    delay: 0, chunkSize: 32, files: { '~/.codex/models_cache.json': JSON.stringify({ models }) },
    scenario({ agent, args, resume }) {
      // Claude's model probe also goes through this platform; only Codex turns are asserted.
      if (agent === 'codex') calls.push(args);
      return resume ? 'turn2' : 'turn1';
    },
    loadSample: async name => name === 'codex-turn1' ? {
      stdout: records([
        { type: 'agent_message', phase: 'commentary', id: 'm0', text: comment },
        { type: 'command_execution', id: 'cmd', command: 'ls docs' },
        { type: 'agent_message', phase: 'final_answer', id: 'm1', text: answer },
      ]),
    } : {
      stdout: records([{ type: 'agent_message', phase: 'final_answer', id: 'm0', text: '4721' }], warning),
      stderr: [
        'Reading additional input from stdin...',
        'Reading additional input from stdin. Close stdin to start the turn.',
        '2026-12-19T13:00:40.235169Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected" }',
        warning,
      ].join('\n'), code: 0,
    },
  });
  const readText = platform.fs.readText;
  await platform.fs.mkdirp('~/Developer/stasiunai');
  platform.fs.readText = path => path === '~/.codex/config.toml' ? configRead.promise : readText(path);
  const transport = memoryTransport();
  // memoryTransport is untyped JS and returns a partial server; the cast is test-only.
  const { server, url } = await startBridge({ platform, serve: transport.serve as BridgeServe });
  const window = Object.assign(new EventTarget(), {
    purifier: { sanitize: () => ({ nodeType: 11, childNodes: [] }) },
  });
  try {
    await withDOM(async root => {
      await importModule('../../src/app.js?codex-regression');
      const folderPill = requireElement(root, '.pill-folder');
      const modelPill = requireElement(root, '.pill-model');
      const permPill = requireElement(root, '.pill-permission');
      const textarea = requireElement(root, '.composer-textarea');
      const send = requireElement<TestElement & HTMLButtonElement>(root, '.btn-send');
      const text = (row: TestElement) => requireAll(row, '.markdown-host').map(host => {
        if (!host.shadowRoot) throw new Error('Test element has no shadow root');
        return host.shadowRoot.querySelector('.plain-fallback')?.textContent;
      }).join('');
      await waitFor(() => modelPill.textContent, 'SonnetSedang');

      // Update working folder via folder picker modal
      folderPill.dispatchEvent(new Event('click'));
      const folderDialog = requireElement<HTMLDialogElement>(root, '.folder-picker-dialog');
      await waitFor(() => folderDialog.open, true);
      const manualInput = requireElement<HTMLInputElement>(folderDialog, '.folder-manual-input');
      await waitFor(() => manualInput.disabled, false);
      manualInput.value = '~/Developer/stasiunai';
      requireElement(folderDialog, '.btn-primary').dispatchEvent(new Event('click'));
      await waitFor(() => folderPill.textContent, 'stasiunai');

      // Update permission via permission pill popover
      permPill.dispatchEvent(new Event('click'));
      const readOnlyItem = requireItem(requireAll(root, '.popover-item'), b => (b.textContent ?? '').includes('Plan'), 'Plan popover item');
      readOnlyItem.dispatchEvent(new Event('click'));
      expect(permPill.textContent).toBe('Plan');

      // Open model popover (triggers lazy loading of Codex models)
      modelPill.dispatchEvent(new Event('click'));
      expect(requireElement(root, '.popover-status').textContent).toBe('Memuat…');

      configRead.resolve('model = "gpt-6.2-sol"\n[profiles.other]\nmodel = "gpt-6.1-terra"\n');
      await waitFor(() => requireAll(root, '.model-menu-item').some(b => b.dataset.model === 'gpt-6.2-sol'), true);
      const codexRows = requireAll(root, '.model-menu-item').filter(b => b.dataset.agent === 'codex');
      expect(codexRows.map(b => b.dataset.model)).toEqual(['gpt-6.1-terra', 'gpt-6.2-sol']);

      // Open reasoning submenu on gpt-6.2-sol and select Rendah (low)
      const solRow = requireItem(codexRows, b => b.dataset.model === 'gpt-6.2-sol', 'gpt-6.2-sol row');
      requireElement(solRow, '.model-item-chevron').dispatchEvent(new Event('click'));
      const lowBtn = requireItem(requireAll(requireElement(root, '.popover-submenu'), '.popover-item'), b => b.dataset.effort === 'low', 'low effort item');
      lowBtn.dispatchEvent(new Event('click'));
      expect(modelPill.textContent).toBe('gpt-6.2-solRendah');

      textarea.value = firstPrompt;
      enter(textarea);
      // Sends go through the persistent queue, so the CLI starts after the row is recorded.
      await waitFor(() => calls.length, 1);
      await waitFor(() => root.querySelector('.msg-row-assistant')?.querySelector<HTMLElement>('.msg-usage')?.hidden, false);
      await waitFor(() => send.attrs.get('aria-label'), 'Kirim');
      expect(calls[0].slice(-6, -1)).toEqual(['-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=low', '--']);
      expect(requireLast(calls[0], 'Codex turn args')).toContain('StasiunAI');
      expect(requireLast(calls[0], 'Codex turn args')).toContain(firstPrompt);
      expect(requireLast(calls[0], 'Codex turn args').endsWith(PLAN_PERMISSION_INSTRUCTION)).toBe(true);
      expect(requireLast(calls[0], 'Codex turn args')).toContain('"preset":"Plan"');
      expect(calls[0]).toContain('read-only');
      const first = requireElement(root, '.msg-row-assistant');
      expect(requireElement(first, '.msg-agent-label').textContent).toBe('Codex');
      expect(requireElement(first, '.msg-agent-model').textContent).toBe('gpt-6.2-sol · low');
      const timeline = requireElement(first, '.message-timeline');
      expect(childElements(timeline).map(node => node.className))
        .toEqual(['work-block', 'markdown-host']);
      const group = requireElement(timeline, '.step-group');
      expect(group.querySelector('.step-item')).toBeNull();
      const work = requireElement(timeline, '.work-block');
      work.open = true;
      work.dispatchEvent(new Event('toggle'));
      const step = requireElement<HTMLDetailsElement>(group, '.step-item');
      expect(requireElement(step, '.step-title').textContent).toContain('ls docs');
      expect(requireElement(first, '.msg-usage').hidden).toBe(false);
      expect(text(first)).toBe(`${comment}\n${answer}`);

      // Switch model to gpt-6.1-terra directly from model popover
      modelPill.dispatchEvent(new Event('click'));
      const terraRow = requireItem(requireAll(root, '.model-menu-item'), b => b.dataset.model === 'gpt-6.1-terra', 'gpt-6.1-terra row');
      terraRow.dispatchEvent(new Event('click'));
      textarea.value = secondPrompt;
      enter(textarea);
      expect(text(first)).toBe(`${comment}\n${answer}`);
      await waitFor(() => calls.length, 2);
      await waitFor(() => requireLast(childElements(requireElement(root, '.messages-inner')), 'last message row').querySelector<HTMLElement>('.msg-notes')?.hidden, false);
      await waitFor(() => send.attrs.get('aria-label'), 'Kirim');
      expect(calls[1].slice(1, 4)).toEqual(['exec', 'resume', 'codex-history']);
      expect(calls[1].slice(-6, -1)).toEqual(['-m', 'gpt-6.1-terra', '-c', 'model_reasoning_effort=low', '--']);
      expect(requireLast(calls[1], 'Codex turn args').startsWith(secondPrompt)).toBe(true);
      expect(requireLast(calls[1], 'Codex turn args').endsWith(PLAN_PERMISSION_INSTRUCTION)).toBe(true);
      expect(requireLast(calls[1], 'Codex turn args')).toContain('"model":"gpt-6.1-terra"');
      const second = requireLast(childElements(requireElement(root, '.messages-inner')), 'second message row');
      expect(text(first)).toBe(`${comment}\n${answer}`);
      expect(text(second)).toBe('4721');
      expect(requireElement(second, '.msg-agent-label').textContent).toBe('Codex');
      expect(requireElement(second, '.msg-agent-model').textContent).toBe('gpt-6.1-terra · low');
      expect(requireElement(second, '.msg-error-box').hidden).toBe(true);
      expect(requireElement(second, '.msg-notes').hidden).toBe(false);
      expect(requireElement(second, '.msg-notes').textContent).toBe(warning);
    }, { location: new URL(url), WebSocket: transport.WebSocket, window });
  } finally {
    server.stop();
  }
});

test('step groups are lazy, retain their position and focus, and keep several details open', () => {
  const copied: string[] = [];
  return withDOM(async root => {
    const message = mapStoredMessage(storedRow({
      id: 'assistant', role: 'assistant', text: 'Awal. Akhir.',
      steps: [
        recordedStep({ id: 'read', kind: 'file', title: 'Baca file', detail: 'README.md', textOffset: 6 }),
        { id: 'list', kind: 'command', title: 'Daftar file', detail: 'index.html', state: 'running', textOffset: 6 },
      ],
    }));
    const record = createMessageNode(message, { onRetry() {} });
    root.append(record.el);
    const timeline = requireElement(record.el, '.message-timeline');
    expect(childElements(timeline).map(el => el.className)).toEqual(['work-block', 'markdown-host']);
    const group = requireElement(timeline, '.step-group');
    expect(requireElement(group, '.step-group-label').textContent).toBe('Menjalankan 1 perintah, 1 langkah lain');
    expect(requireElement(group, '.step-group-preview').textContent).toBe('Daftar file');
    expect(group.querySelector('.step-item')).toBeNull();
    const work = requireElement(timeline, '.work-block');
    work.open = true;
    work.dispatchEvent(new Event('toggle'));

    const [step, second] = requireAll(group, '.step-item');
    expect(step.querySelector('.step-detail')).toBeNull();
    step.open = true;
    step.dispatchEvent(new Event('toggle'));
    expect(requireElement(step, '.step-detail').textContent).toBe('README.md');

    const summary = requireElement(step, 'summary');
    summary.focus();
    const list = requireElement(group, '.step-group-list');
    list.scrollTop = 20;
    record.update({
      ...message, text: 'Awal. Akhir. Lanjutan.',
      steps: [...(message.steps ?? []),
        agentStep({ id: 'edit', kind: 'file', title: 'Edit file', detail: 'Edit', textOffset: 6 }),
        agentStep({ id: 'test', kind: 'command', title: 'Tes', detail: 'bun test', textOffset: 13 }),
      ],
    });
    // Narration splitting the steps: the process folds into one work block, the answer stays outside.
    expect(childElements(timeline).map(el => el.className)).toEqual(['work-block', 'markdown-host']);
    expect(timeline.querySelector('.work-block')).toBe(work);
    expect(work.open).toBe(true);
    expect(requireElement(work, '.work-block-body').children.map(el => el.className))
      .toEqual(['markdown-host', 'step-group', 'markdown-host', 'step-group']);
    expect(timeline.querySelector('.step-group')).toBe(group);
    expect(group.querySelector('.step-item')).toBe(step);
    expect(requireElement(group, '.step-group-label').textContent).toBe('Menjalankan 1 perintah, 2 langkah lain');
    expect(list.scrollTop).toBe(20);
    expect(step.open).toBe(true);

    second.open = true;
    second.dispatchEvent(new Event('toggle'));
    expect(step.open).toBe(true);
    expect(requireElement(step, '.step-detail').textContent).toBe('README.md');
    expect(requireElement(second, '.step-detail').textContent).toBe('index.html');
    step.open = false;
    step.dispatchEvent(new Event('toggle'));
    expect(step.querySelector('.step-detail')).toBeNull();
    expect(second.open).toBe(true);

    const copy = requireElement(record.el, '.msg-copy');
    expect(copy.getAttribute('aria-label')).toBe('Salin pesan');
    expect(copy.textContent).toBe('');
    copy.dispatchEvent(new Event('click'));
    await waitFor(() => record.el.querySelector<HTMLElement>('.msg-copy-feedback')?.textContent, 'Pesan tersalin');
    expect(copy.dataset.result).toBe('success');
    expect(copied).toEqual(['Awal. Akhir. Lanjutan.']);
  }, { navigator: { clipboard: { writeText: async (text: string) => copied.push(text) } } });
});

test('the assistant header shows the phase while waiting and three dots while working', () => withDOM(root => {
  const message = chatMessage({ id: 'reply', role: 'assistant', status: 'streaming', text: '' });
  const record = createMessageNode(message, { onRetry() {} });
  root.append(record.el);
  const badge = requireElement(root, '.msg-status-badge');
  const timer = requireElement(root, '.msg-work-time');
  const loader = requireElement(badge, '.msg-status-loader');
  try {
    expect(badge.textContent).toBe('Menjalankan');
    expect(badge.getAttribute('role')).toBe('status');
    expect(requireElement(badge, '.sr-only').textContent).toBe('Menjalankan');
    expect(badge.dataset.activity).toBe('working');
    expect(timer.hidden).toBe(true);
    expect(loader.hidden).toBe(false);
    expect(loader.children).toHaveLength(3);
    expect(loader.getAttribute('aria-hidden')).toBe('true');
    record.update({ ...message, activity: 'preparing' });
    expect(badge.querySelector('.sr-only')).toBeNull();
    expect(badge.textContent).toBe('Menyiapkan permintaan');
    expect(badge.dataset.activity).toBe('preparing');
    expect(loader.hidden).toBe(false);
    record.update({ ...message, activity: 'waiting' });
    expect(badge.querySelector('.sr-only')).toBeNull();
    expect(badge.textContent).toBe('Menunggu respons agen');
    expect(badge.dataset.activity).toBe('waiting');
    record.update({ ...message, activity: 'working', text: 'Balasan mulai tampil' });
    expect(badge.textContent).toBe('Menjalankan');
    expect(requireElement(badge, '.sr-only').textContent).toBe('Menjalankan');
    expect(badge.dataset.activity).toBe('working');
    expect(badge.querySelector('.msg-status-loader')).toBe(loader);

    for (const [status, label] of [['done', 'Selesai'], ['stopped', 'Dihentikan'], ['error', 'Gagal']] as const) {
      record.update({ ...message, status, durationMs: 3000 });
      expect(badge.textContent).toBe(label);
      expect(badge.querySelector('.sr-only')).toBeNull();
      expect(badge.dataset.activity).toBe('');
      expect(loader.hidden).toBe(true);
      expect(timer.textContent).toBe('3 dtk');
    }

    for (const [durationMs, expected] of [
      [59_999, '59 dtk'],
      [60_000, '1 mnt'],
      [90_000, '1 mnt 30 dtk'],
      [180_000, '3 mnt'],
    ] as const) {
      record.update({ ...message, status: 'done', durationMs });
      expect(timer.textContent).toBe(expected);
    }
  } finally {
    record.cleanup?.();
  }
}));

test('Markdown consumes fences with extra info and keeps the surrounding paragraphs', async () => {
  const cwd = new URL('../../', import.meta.url).pathname;
  const markdown = ['Sebelum', '````js contoh', 'let start = "<tag>";', '```', '````', 'Sesudah'].join('\n');
  const { stdout, code, signal } = await createNodePlatform().proc.run(process.execPath, ['-e',
    'import { markdownToHtml } from "./src/ui/markdown.js"; console.log(markdownToHtml(process.argv[1]));',
    markdown], { cwd, timeout: 1_500 });
  expect(signal).toBeNull();
  expect(code).toBe(0);
  expect(stdout).toContain('<p>Sebelum</p>');
  expect(stdout).toContain('<span>js</span>');
  expect(stdout.replace(/<\/?span(?: [^>]+)?>/g, '')).toContain('let start = &quot;&lt;tag&gt;&quot;;\n```');
  expect(stdout).toContain('<p>Sesudah</p>');
});

test('agent-switch divider reveals its handoff summary, and a blocking limit offers the suggested agent', () => withDOM(() => {
  const divider = createMessageNode({ id: 'd', role: 'divider', createdAt: 1, toAgent: 'codex', toModel: 'sol' }, { onRetry() {} });
  expect(requireElement(divider.el, '.msg-divider-details').className).not.toContain('has-summary');
  divider.update(chatMessage({ id: 'd', role: 'divider', summary: 'Tujuan: tombol simpan' }));
  expect(requireElement(divider.el, '.msg-divider-details').className).toContain('has-summary');
  expect(requireElement(divider.el, '.msg-divider-summary').textContent).toBe('Tujuan: tombol simpan');

  const picked: [string | undefined, string][] = [];
  const message = chatMessage({
    id: 'a', role: 'assistant', createdAt: 1, agent: 'claude', text: '', steps: [], status: 'error',
    limit: { agent: 'claude', status: 'blocked', utilization: 1 }, error: { message: 'habis' },
  });
  const handlers: MessageNodeHandlers = { suggestAgent: () => 'codex', onContinueWith: (agent, id) => { picked.push([agent, id]); }, onRetry() {} };
  const record = createMessageNode(message, handlers);
  record.update(message);
  const button = requireElement(record.el, '.msg-limit-continue');
  expect(button.hidden).toBe(false);
  expect(button.textContent).toContain('Codex');
  button.dispatchEvent(new Event('click'));
  expect(picked).toEqual([['codex', 'a']]);

  const warning = createMessageNode({ ...message, limit: { agent: 'claude', status: 'allowed', utilization: 0.85 } }, handlers);
  warning.update({ ...message, limit: { agent: 'claude', status: 'allowed', utilization: 0.85 } });
  expect(requireElement(warning.el, '.msg-limit-continue').hidden).toBe(true);
}));

test('file steps that produced an artifact link to the right-panel preview without toggling the step', () => withDOM(root => {
  const opened: string[] = [];
  const handlers: MessageNodeHandlers = {
    artifactForStep: (step: { detail: string }) => (step.detail.endsWith('.png') ? step.detail : ''),
    onRetry() {},
    onOpenArtifact: (path: string) => opened.push(path),
  };
  const message = chatMessage({
    id: 'a', role: 'assistant', createdAt: 1, agent: 'codex', text: '', status: 'done',
    steps: [
      { id: 's1', kind: 'file', title: 'Gambar dihasilkan', detail: '/h/.stasiunai/artifacts/c/images/codex-a.png', state: 'done' },
      { id: 's2', kind: 'file', title: 'Perubahan file', detail: 'src/a.js', state: 'done' },
    ],
  });
  const record = createMessageNode(message, handlers);
  root.append(record.el);
  record.update(message);
  const group = requireElement(record.el, '.step-group');
  group.open = true;
  group.dispatchEvent(new Event('toggle'));
  const [withLink, without] = record.el.querySelectorAll('.step-item');
  const link = requireElement(withLink, '.step-open');
  expect(link.hidden).toBe(false);
  expect(requireElement(without, '.step-open').hidden).toBe(true);
  let prevented = false;
  link.dispatchEvent(Object.assign(new Event('click', { cancelable: true }), { preventDefault() { prevented = true; } }));
  expect(prevented).toBe(true);
  expect(opened).toEqual(['/h/.stasiunai/artifacts/c/images/codex-a.png']);
}));

test('usage footer displays cache write/read and thinking breakdown consistently', () => withDOM(root => {
  const record = createMessageNode({
    id: 'u1', role: 'assistant', createdAt: 1, agent: 'claude', text: 'ok', status: 'done',
    usage: usageFixture({ inputTokens: 40085, outputTokens: 4, cacheWriteTokens: 20784, cacheReadTokens: 19299 }),
  }, { onRetry() {} });
  root.append(record.el);
  const usageEl = requireElement(record.el, '.msg-usage');
  expect(usageEl.hidden).toBe(false);
  expect(usageEl.textContent).toContain('2 baru');
  expect(usageEl.textContent).toContain('tulis cache');
  expect(usageEl.textContent).toContain('baca cache');

  record.update({
    id: 'u1', role: 'assistant', createdAt: 1, agent: 'agy', text: 'ok', status: 'done',
    usage: usageFixture({ inputTokens: 14043, outputTokens: 27, thinkingTokens: 25 }),
  });
  expect(usageEl.textContent).toContain('25 penalaran');
  expect(usageEl.textContent).not.toContain('cache');
}));

test('topbar context meter shows usage levels, resets after compact divider, and triggers compact popover', async () => {
  await withDOM(async root => {
    expect(formatCompactTokens(42_500)).toBe('43K');
    expect(formatCompactTokens(1_000_000)).toBe('1M');
    const host = document.createElement('div');
    root.append(host);
    let opened = null as { content: HTMLElement } | null;
    let compacted = 0;
    const meter = createContextMeter(host, {
      popover: {
        openCustom(opts) { opened = opts; return true; },
        close() { opened = null; },
      },
      async onCompact() { compacted += 1; },
    });

    const conv = conversationFixture({
      id: 'c1', persisted: true, running: false, activeAgent: 'claude',
      messages: [
        chatMessage({
          id: 'a1', role: 'assistant', agent: 'claude', status: 'done',
          usage: usageFixture({ inputTokens: 124_803, contextTokens: 65_000, contextWindow: 1_000_000, outputTokens: 800, cacheReadTokens: 50_000 }),
        }),
      ],
    });
    meter.render(conv);
    const btn = requireElement(host, '.context-meter-btn');
    expect(btn.hidden).toBe(false);
    expect(btn.dataset.level).toBe('warn');
    expect(requireElement<HTMLElement>(requireElement(btn, '.context-meter-track'), '.context-progress-fill').style.width).toBe('7%');
    expect(requireElement(btn, '.context-meter-label').textContent).toBe('65K');

    btn.dispatchEvent(new Event('click'));
    expect(opened).not.toBeNull();
    expect(requireElement(requireOpened(opened).content, '.context-progress-bar').getAttribute('aria-valuenow')).toBe('7');
    expect(requireOpened(opened).content.querySelector('.context-popover-pct')).toBeNull();
    const compactBtn = requireElement(requireOpened(opened).content, '.context-compact-btn');
    compactBtn.dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(compacted).toBe(1);

    conv.messages.push(chatMessage({ id: 'd1', role: 'divider', kind: 'compact', summary: 'Ringkasan padat' }));
    expect(activeSessionContext(conv)).toBeNull();
    meter.render(conv);
    expect(btn.hidden).toBe(true);

    const divider = createMessageNode(requireLast(conv.messages, 'last message'), { onRetry() {} });
    expect(requireElement(divider.el, '.msg-divider-pill').textContent).toBe('Konteks dipadatkan');
    expect(requireElement(divider.el, '.msg-divider-summary').textContent).toBe('Ringkasan padat');
  });
});

function requireOpened<T>(value: T | null): T {
  if (value === null) throw new Error('Test popover was not opened');
  return value;
}

function readyComposer(root: HTMLElement, onSend: (text: string) => boolean | Promise<boolean>) {
  const store = createStore();
  store.state.platformMode = 'demo';
  store.state.modelsByAgent.claude = [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'] }];
  const conv = store.getActiveConversation();
  conv.activeModel = 'sonnet';
  const composer = createComposer(root, { onStop() {}, onSend });
  const textarea = requireElement(root, '.composer-textarea');
  const chips = () => requireAll(root, '.attachment-chip-name').map(el => el.textContent);
  const attach = async (name: string) => composer.handleFiles([{
    name, size: 4, type: 'text/plain', text: async () => 'isi',
  }]);
  return { store, conv, composer, textarea, chips, attach };
}

for (const method of ['Kirim', 'Enter', 'Enter dengan reduced motion']) {
  test(`first message sent via ${method} moves the composer only when motion is enabled`, () => {
    const reduced = method.includes('reduced motion');
    return withDOM(async root => {
      const { store, conv, composer, textarea } = readyComposer(root, text => {
        conv.messages.push(chatMessage({ id: 'first', role: 'user', text }));
        composer.render(store.state, conv);
        return true;
      });
      const frame = requireElement(root, '.composer-frame');
      frame.getBoundingClientRect = () => ({
        left: 100,
        top: root.className.includes('is-chat-start') ? 300 : 600,
      }) as DOMRect;
      const played: unknown[] = [];
      let cancelled = false;
      Object.assign(frame, { animate: (keyframes: unknown) => {
        played.push(keyframes);
        return { cancel() { cancelled = true; } };
      } });

      composer.render(store.state, conv);
      textarea.value = 'Pesan pertama';
      if (method === 'Kirim') requireElement<TestElement & HTMLButtonElement>(root, '.btn-send').dispatchEvent(new Event('click'));
      else enter(textarea);
      await Promise.resolve();

      expect(root.className.includes('is-chat-start')).toBe(false);
      expect(played).toEqual(reduced ? [] : [[
        { transform: 'translate(0px, -300px)' },
        { transform: 'none' },
      ]]);
      composer.render(store.state, store.addConversation());
      composer.render(store.state, conv);
      await Promise.resolve();
      expect(cancelled).toBe(!reduced);
      expect(played).toHaveLength(reduced ? 0 : 1);
      expect(root.className.includes('is-chat-opening')).toBe(false);
    }, { matchMedia: (query: string) => ({ matches: !reduced && query.includes('no-preference') }) });
  });
}

test('composer keeps network approval in the turn card', () => withDOM(async root => {
  const { store, conv, composer } = readyComposer(root, () => true);
  conv.activeAgent = 'codex';
  conv.activePermission = 'read-only';
  composer.render(store.state, conv);
  expect(root.querySelector('.pill-network')).toBeNull();
}));

test('attachment processing keeps the files in the chat where the picker opened', () => withDOM(async root => {
  const { store, conv, composer, chips, attach } = readyComposer(root, () => true);
  composer.render(store.state, conv);
  const second = store.addConversation({ persisted: true, loaded: true });
  composer.render(store.state, second);
  const content = Promise.withResolvers<string>();
  const pending = composer.handleFiles([{
    name: 'a.txt', size: 3, type: 'text/plain', text: () => content.promise,
  }], conv);
  await attach('b.txt');
  content.resolve('isi');
  await pending;
  expect(chips()).toEqual(['b.txt']);

  composer.render(store.state, conv);
  expect(chips()).toEqual(['a.txt']);
}));

test('an accepted attachment send only clears its origin chat and keeps another draft intact', () => withDOM(async root => {
  const pending = Promise.withResolvers<boolean>();
  const { store, conv, composer, textarea, chips, attach } = readyComposer(root, () => pending.promise);
  composer.render(store.state, conv);
  textarea.value = 'kirim dari A';
  await attach('a.txt');
  expect(chips()).toEqual(['a.txt']);
  enter(textarea);

  const second = store.addConversation({ persisted: true, loaded: true });
  composer.render(store.state, second);
  textarea.value = 'draf B';
  await attach('b.txt');
  expect(chips()).toEqual(['b.txt']);

  pending.resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(textarea.value).toBe('draf B');
  expect(chips()).toEqual(['b.txt']);

  composer.render(store.state, conv);
  expect(textarea.value).toBe('');
  expect(chips()).toEqual([]);
  second.messages = [];
  second.loaded = false;
  composer.render(store.state, second);
  second.loaded = true;
  composer.render(store.state, second);
  expect(textarea.value).toBe('draf B');
  expect(chips()).toEqual(['b.txt']);
}));

test('newer text and attachments in the origin chat survive its completed send', () => withDOM(async root => {
  const pending = Promise.withResolvers<boolean>();
  const { store, conv, composer, textarea, chips, attach } = readyComposer(root, () => pending.promise);
  composer.render(store.state, conv);
  textarea.value = 'pesan lama';
  await attach('lama.txt');
  enter(textarea);

  textarea.value = 'pesan lama ditambah baru';
  await attach('baru.txt');
  pending.resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(textarea.value).toBe('pesan lama ditambah baru');
  expect(chips()).toEqual(['baru.txt']);

  const other = store.addConversation({ persisted: true, loaded: true });
  composer.render(store.state, other);
  composer.render(store.state, conv);
  expect(textarea.value).toBe('pesan lama ditambah baru');
  expect(chips()).toEqual(['baru.txt']);
}));

test('failed attachment sends keep the error and draft on the origin chat', () => withDOM(async root => {
  const pending = Promise.withResolvers<boolean>();
  const { store, conv, composer, textarea, chips, attach } = readyComposer(root, () => pending.promise);
  composer.render(store.state, conv);
  textarea.value = 'akan gagal';
  await attach('a.txt');
  enter(textarea);

  const second = store.addConversation({ persisted: true, loaded: true });
  composer.render(store.state, second);
  textarea.value = 'draf B';
  await attach('b.txt');
  pending.reject(new Error('server menolak'));
  await Promise.resolve();
  await Promise.resolve();
  expect(textarea.value).toBe('draf B');
  expect(chips()).toEqual(['b.txt']);
  expect(requireElement(root, '.composer-attach-error').hidden).toBe(true);

  composer.render(store.state, conv);
  expect(textarea.value).toBe('akan gagal');
  expect(chips()).toEqual(['a.txt']);
  expect(requireElement(root, '.composer-attach-error').textContent).toBe('server menolak');
}));

test('a failed text-only send restores the origin draft instead of another chat', () => withDOM(async root => {
  const pending = Promise.withResolvers<boolean>();
  const { store, conv, composer, textarea } = readyComposer(root, () => pending.promise);
  composer.render(store.state, conv);
  textarea.value = 'pesan tanpa lampiran';
  enter(textarea);
  expect(textarea.value).toBe('');

  const second = store.addConversation({ persisted: true, loaded: true });
  composer.render(store.state, second);
  textarea.value = 'draf B';
  pending.reject(new Error('tidak tersimpan'));
  await Promise.resolve();
  await Promise.resolve();
  expect(textarea.value).toBe('draf B');
  expect(requireElement(root, '.composer-attach-error').hidden).toBe(true);

  composer.render(store.state, conv);
  expect(textarea.value).toBe('pesan tanpa lampiran');
  expect(requireElement(root, '.composer-attach-error').textContent).toBe('tidak tersimpan');
}));

test('a send keeps targeting the origin chat after its draft gets a persistent id', () => withDOM(async root => {
  const pending = Promise.withResolvers<boolean>();
  const { store, conv, composer, textarea, chips, attach } = readyComposer(root, () => pending.promise);
  composer.render(store.state, conv);
  textarea.value = 'simpan chat baru';
  await attach('a.txt');
  enter(textarea);

  conv.id = 'saved-chat';
  conv.persisted = true;
  const second = store.addConversation({ loaded: true });
  composer.render(store.state, second);
  textarea.value = 'draf B';
  pending.resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(textarea.value).toBe('draf B');

  composer.render(store.state, conv);
  expect(textarea.value).toBe('');
  expect(chips()).toEqual([]);
}));

test('a failed text send with a newer draft keeps the draft and reports the lost message', () => withDOM(async root => {
  const pending = Promise.withResolvers<boolean>();
  const { store, conv, composer, textarea } = readyComposer(root, () => pending.promise);
  composer.render(store.state, conv);
  textarea.value = 'pesan lama';
  enter(textarea);
  textarea.value = 'draf baru';
  pending.resolve(false);
  await Promise.resolve();
  await Promise.resolve();
  expect(textarea.value).toBe('draf baru');
  expect(requireElement(root, '.composer-attach-error').textContent).toBe('Pesan sebelumnya tidak terkirim.');
}));

test('synchronous send results clear on success and keep the text on rejection or throw', () => withDOM(async root => {
  let mode = 'ok';
  const { store, conv, composer, textarea } = readyComposer(root, () => {
    if (mode === 'throw') throw new Error('gagal sinkron');
    return mode === 'ok';
  });
  composer.render(store.state, conv);
  textarea.value = 'a';
  mode = 'no';
  enter(textarea);
  expect(textarea.value).toBe('a');
  mode = 'throw';
  enter(textarea);
  expect(textarea.value).toBe('a');
  expect(requireElement(root, '.composer-attach-error').textContent).toBe('gagal sinkron');
  mode = 'ok';
  enter(textarea);
  expect(textarea.value).toBe('');
}));

test('text-only sends do not block the next message and rejections raise onSendError', () => withDOM(async root => {
  const pending: PromiseWithResolvers<boolean>[] = [];
  const errors: unknown[] = [];
  const { store, conv, composer, textarea } = readyComposer(root, () => {
    const d = Promise.withResolvers<boolean>();
    pending.push(d);
    return d.promise;
  });
  composer.render(store.state, conv);
  // readyComposer has no onSendError hook, so recreate with one.
  root.innerHTML = '';
  const c2 = createComposer(root, { onStop() {}, onSend: () => { const d = Promise.withResolvers<boolean>(); pending.push(d); return d.promise; }, onSendError: (m: unknown) => errors.push(m) });
  c2.render(store.state, conv);
  const ta = requireElement<HTMLTextAreaElement>(root, '.composer-textarea');
  ta.value = 'satu';
  enter(ta);
  ta.value = 'dua';
  enter(ta);
  expect(pending.length).toBe(2);
  pending[0].reject(new Error('gagal satu'));
  await Promise.resolve();
  await Promise.resolve();
  expect(errors).toEqual(['gagal satu']);
}));


test('Tanya is available for local and worktree Codex and ACP chats, but stays limited for remote ACP', () => withDOM(root => {
  const store = createStore();
  store.state.platformMode = 'bridge';
  const conv = store.getActiveConversation();
  conv.activePermission = 'ask';
  const composer = createComposer(root, { onStop() {}, onSend: () => true });
  const pill = requireElement(root, '.pill-permission');
  for (const agent of ['codex', 'agy'] as const) {
    conv.activeAgent = agent;
    conv.remote = false;
    conv.worktree = null;
    composer.render(store.state, conv);
    expect(pill.textContent).toBe('Tanya');
    pill.dispatchEvent(new Event('click'));
    const item = requireItem(requireAll(root, '.popover-item'), node => (node.textContent ?? '').startsWith('Tanya'), 'Tanya popover item');
    expect(item).toBeTruthy();
    item.dispatchEvent(new Event('click'));
    conv.worktree = { path: '/work', base: 'main', repo: 'stasiunai' };
    composer.render(store.state, conv);
    expect(pill.textContent).toBe('Tanya');
    pill.dispatchEvent(new Event('click'));
    const wtItem = requireItem(requireAll(root, '.popover-item'), node => (node.textContent ?? '').startsWith('Tanya'), 'Tanya popover item');
    expect(wtItem).toBeTruthy();
    wtItem.dispatchEvent(new Event('click'));
  }
  conv.activeAgent = 'agy';
  conv.remote = true;
  composer.render(store.state, conv);
  expect(pill.textContent).toBe('Terbatas');
  pill.dispatchEvent(new Event('click'));
  expect(requireAll(root, '.popover-item').find(node => (node.textContent ?? '').startsWith('Tanya'))).toBeUndefined();
}));

test('notification clicks preserve the composer draft across chats', () => withDOM(root => {
  const { store, conv, composer, textarea } = readyComposer(root, async () => true);
  const other = store.addConversation({ persisted: true, loaded: true });
  store.selectConversation(conv.id);
  composer.render(store.state, conv);
  textarea.value = 'Draf belum dikirim';
  textarea.dispatchEvent(new Event('input'));
  const click = (id: string) => openNotificationChat(store.state, id, target => {
    store.selectConversation(target);
    composer.render(store.state, store.getActiveConversation());
  }, message => { throw new Error(message); });
  click(other.id);
  expect(textarea.value).toBe('');
  click(conv.id);
  expect(textarea.value).toBe('Draf belum dikirim');
}));
