import { expect, test } from 'bun:test';
import { createBlockedCard, createQuestionCard } from '../../src/ui/turn-cards.js';
import { activeTurnPrompt, createTurnDock } from '../../src/ui/turn-dock.js';
import { createQueueStrip, taskStatus } from '../../src/ui/task-panel.js';
import type { TaskQueue } from '../../src/ui/task-panel.js';
import type { TaskItem } from '../../src/ui/task-queue.js';
import { createWorktreeDialog } from '../../src/ui/worktree-dialog.js';
import type { WorktreeDialogOptions } from '../../src/ui/worktree-dialog.js';
import { createWorktreePill } from '../../src/ui/worktree-pill.js';
import type { WorktreePillController, WorktreePillDeps } from '../../src/ui/worktree-pill.js';
import { createConversation } from '../../src/ui/state.js';
import type { PermissionBlock } from '../../src/core/permission-block.js';
import type { MessageQuestion } from '../../src/ui/turn-outcome.js';
import { requireAll, requireElement, requireMatch, withDOM } from './dom-fixture.js';
import { chatMessage, partial } from './partial-fixtures.js';

const click = (node: EventTarget) => node.dispatchEvent(new Event('click'));
const texts = (root: Element, selector: string) => Array.from(root.querySelectorAll(selector)).map(node => node.textContent);

function permissionBlock(overrides: Partial<PermissionBlock>): PermissionBlock {
  return {
    state: 'blocked',
    source: 'preset',
    agent: 'codex',
    permission: 'read-only',
    tool: 'file_change',
    path: null,
    write: true,
    message: '',
    actions: ['change-permission'],
    ...overrides,
  };
}

test('question card answers with an option once and shows the answered state', () => withDOM(async () => {
  const answers: [string, string][] = [];
  const card = createQuestionCard({ onAnswerQuestion: (id, answer) => { answers.push([id, answer]); return true; } }, () => 'm1');
  const question: MessageQuestion = { id: 'q1', prompt: 'Warna?', options: ['Merah', 'Biru'], status: 'pending' };
  card.update(question);
  expect(card.el.hidden).toBe(false);
  expect(requireElement(card.el, '.turn-card-title').textContent).toBe('Butuh jawaban');
  const [, biru] = card.el.querySelectorAll('.question-option');
  click(biru);
  click(biru);
  await Bun.sleep(0);
  expect(answers).toEqual([['m1', 'Biru']]);
  card.update({ ...question, status: 'answered', answer: 'Biru' });
  expect(requireElement(card.el, '.turn-card-answer').textContent).toBe('Jawabanmu: Biru');
  expect(card.el.querySelector('.question-option')).toBeNull();
}));

test('question card submits on Enter and enables submit button only when text is entered', () => withDOM(async () => {
  const answers: [string, string][] = [];
  const card = createQuestionCard({ onAnswerQuestion: (id, answer) => { answers.push([id, answer]); return true; } }, () => 'm-enter');
  card.update({ id: 'q2', prompt: 'Nama cabang?', options: [], status: 'pending' });
  const input = requireElement(card.el, '.question-input');
  const submit = requireElement(card.el, '.question-submit-btn');
  expect(submit.disabled).toBe(true);
  input.value = 'feat/baru';
  input.dispatchEvent(new Event('input'));
  expect(submit.disabled).toBe(false);
  input.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', shiftKey: false }));
  await Bun.sleep(0);
  expect(answers).toEqual([['m-enter', 'feat/baru']]);
}));

test.each([
  ['Untuk giliran ini', 'turn'],
  ['Untuk chat ini', 'chat'],
] as const)('blocked card confirms Auto for %s before retrying and keeps technical details', (label, scope) => withDOM(async () => {
  const calls: [string, string, 'chat' | 'turn' | undefined][] = [];
  const card = createBlockedCard({ onRecoverPermission: (id, action, scope) => { calls.push([id, action, scope]); } }, () => 'm2');
  card.update({
    blocked: permissionBlock({ state: 'blocked', source: 'preset', message: 'Codex tidak bisa menyimpan file a.md.', actions: ['change-permission'], folder: '/p' }),
    denials: [{ tool: 'file_change', path: '/p/a.md', write: true }], notes: ['sandbox: read-only'], usage: { inputTokens: 5, outputTokens: 2 },
  });
  expect(requireElement(card.el, '.turn-card-title').textContent).toBe('Terblokir oleh izin');
  click(requireMatch(card.el, 'button', node => node.textContent === 'Ubah izin dan coba lagi'));
  expect(calls).toEqual([]);
  expect(card.el.textContent).toContain('/p');
  click(requireMatch(card.el, 'button', node => node.textContent === label));
  expect(calls).toEqual([['m2', 'edit', scope]]);
  const log = requireElement(card.el, '.turn-card-log').textContent;
  expect(log).toContain('Ditolak: file_change · /p/a.md');
  expect(log).toContain('Token: 5 masuk · 2 keluar');
}));

test('chat status for sidebar rows and queued messages in the composer card', () => withDOM(async () => {
  const running = createConversation({ id: 'run', title: 'Sedang jalan', running: true, messages: [] });
  const paused = createConversation({ id: 'wait', title: 'Dijeda' });
  const idle = createConversation({ id: 'idle', title: 'Diam' });
  const queued: TaskItem[] = [partial<TaskItem>({ id: 't1', conversationId: 'wait', kind: 'message', titleText: 'pesan antre', context: partial<TaskItem['context']>({ agent: 'codex' }) })];
  const queue = partial<TaskQueue>({
    queued: id => (id === 'wait' ? queued : []), hasQuestion: () => false, interruptedFor: () => [],
    holdReason: conv => (conv.id === 'wait' ? 'paused' : ''), isPaused: id => id === 'wait',
  });
  expect(taskStatus(running, queue)?.tone).toBe('running');
  expect(taskStatus(paused, queue)).toMatchObject({ tone: 'paused', queued: 1 });
  expect(taskStatus(idle, queue)).toBeNull();

  const actions: [string, string][] = [];
  const strip = createQueueStrip({
    onCancel: id => { actions.push(['cancel', id]); }, onSendNow: id => { actions.push(['now', id]); },
    onResume: id => { actions.push(['resume', id]); },
  });
  strip.render(paused, queue);
  expect(strip.el.hidden).toBe(false);
  expect(texts(strip.el, '.composer-queue-text')).toEqual(['pesan antre']);
  expect(requireElement(strip.el, '.composer-queue-note').textContent).toContain('dijeda');
  click(requireMatch(strip.el, 'button', node => node.textContent === 'Lanjutkan'));
  click(requireMatch(strip.el, '.composer-queue-btn', node => node.getAttribute('aria-label') === 'Kirim sekarang'));
  click(requireMatch(strip.el, '.composer-queue-btn', node => node.getAttribute('aria-label') === 'Batalkan pesan ini'));
  expect(actions).toEqual([['resume', 'wait'], ['now', 't1'], ['cancel', 't1']]);
  strip.render(idle, queue);
  expect(strip.el.hidden).toBe(true);
}));

test('worktree pill switches new and ongoing chats, and offers recovery for a missing folder', () => withDOM(async () => {
  const calls: string[] = [];
  const worktrees = partial<WorktreePillController>({
    busy: () => false,
    choose: (conv, mode) => { conv.workdirMode = mode; calls.push(mode); },
    moveToWorktree: async () => { calls.push('move'); },
    recover: async (_conv, choice) => { calls.push(choice); },
    blocks: async () => ['Worktree punya perubahan lokal yang belum masuk commit.'],
    remove: async () => [],
  });
  let menu: Parameters<WorktreePillDeps['popover']['openMenu']>[0] | null = null;
  const popover: WorktreePillDeps['popover'] = { openMenu: opts => { menu = opts; } };
  const dialogs: WorktreeDialogOptions[] = [];
  const dialog = partial<WorktreePillDeps['dialog']>({ open: options => { dialogs.push(options); } });
  const pill = createWorktreePill({ worktrees, popover, dialog });
  const conv = createConversation({ projectId: 'p' });
  conv.loaded = true;
  pill.render(conv);
  expect(pill.el.hidden).toBe(true);

  conv.gitBase = { root: '/repo', head: 'a'.repeat(40), label: 'aaaaaaa awal' };
  pill.render(conv);
  expect(pill.el.hidden).toBe(false);
  expect(pill.el.textContent).toContain('Folder proyek');
  click(pill.el);
  const pick = (label: string) => {
    const item = menu?.items.find(entry => entry.label === label);
    if (!item) throw new Error(`Missing menu item: ${label}`);
    return item;
  };
  expect(pick('Worktree terpisah').description).toContain('aaaaaaa awal');
  pick('Worktree terpisah').onSelect?.();
  pill.render(conv);
  expect(pill.el.textContent).toContain('Worktree baru');

  // An ongoing chat asks for confirmation before moving.
  conv.workdirMode = 'project';
  conv.messages.push(chatMessage({ id: 'm1', role: 'user', text: 'halo' }));
  click(pill.el);
  pick('Worktree terpisah').onSelect?.();
  expect((dialogs[0].body ?? []).join(' ')).toContain('Claude Code');
  await dialogs[0].onConfirm?.(false);

  conv.worktree = { path: '/home/.stasiunai/worktrees/repo-x', base: 'a'.repeat(40), repo: '/repo' };
  conv.worktreeMissing = true;
  pill.render(conv);
  expect(pill.el.dataset.tone).toBe('warning');
  click(pill.el);
  pick('Buat ulang worktree').onSelect?.();
  await Bun.sleep(0);
  conv.worktreeMissing = false;
  pill.render(conv);
  expect(pill.el.textContent).toContain('Worktree · aaaaaaa');
  click(pill.el);
  pick('Hapus worktree').onSelect?.();
  await Bun.sleep(0);
  expect(dialogs[1].title).toBe('Worktree belum bisa dihapus');
  expect(dialogs[1].reasons).toHaveLength(1);
  expect(calls).toEqual(['worktree', 'move', 'recreate']);
}));

test('inline turn dock renders single-choice options, submits custom answer on Enter, and recovers blocked permissions', () => withDOM(async () => {
  const answers: [string, string][] = [];
  const recovered: [string, string, 'chat' | 'turn' | undefined][] = [];
  const dock = createTurnDock({
    onAnswerQuestion: (id, text) => { answers.push([id, text]); return true; },
    onRecoverPermission: (id, action, scope) => { recovered.push([id, action, scope]); },
  });

  const conv = createConversation({ id: 'c-dock' });
  conv.messages.push(chatMessage({
    id: 'm-q', role: 'assistant', status: 'done',
    question: { id: 'q1', prompt: 'Pilih framework?', options: ['React', 'Vue'], status: 'pending' },
  }));
  expect(activeTurnPrompt(conv)).toMatchObject({ kind: 'question' });
  dock.render(conv);
  expect(dock.el.hidden).toBe(false);
  expect(dock.el.querySelectorAll('.turn-dock-option')).toHaveLength(2);
  expect(requireElement(dock.el, '.turn-dock-options').dataset.selection).toBe('single');
  const submitBtn = requireElement(dock.el, '.turn-dock-submit');
  expect(submitBtn.disabled).toBe(true);
  click(dock.el.querySelectorAll('.turn-dock-option')[1]);
  expect(answers).toEqual([]);
  expect(submitBtn.disabled).toBe(false);
  requireElement(dock.el, '.turn-dock-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await Bun.sleep(0);
  expect(answers).toEqual([['m-q', 'Vue']]);

  if (conv.messages[0].question) conv.messages[0].question.status = 'answered';
  conv.messages.push(chatMessage({
    id: 'm-b', role: 'assistant', status: 'done',
    blocked: permissionBlock({ state: 'blocked', source: 'preset', message: 'Bash diblokir.', actions: ['change-permission'], suggestedPermission: 'edit', folder: '/p' }),
  }));
  dock.render(conv);
  expect(dock.el.dataset.kind).toBe('blocked');
  click(requireElement(dock.el, '.turn-dock-btn-primary'));
  click(requireElement(dock.el, '.turn-dock-btn-primary'));
  expect(recovered).toEqual([['m-b', 'edit', 'turn']]);
  if (conv.messages[1].blocked) conv.messages[1].blocked = { ...conv.messages[1].blocked, state: 'resolved' };
  dock.render(conv);
  expect(dock.el.hidden).toBe(true);

  conv.messages.push(chatMessage({
    id: 'm-multi', role: 'assistant', status: 'done',
    question: { id: 'q-multi', prompt: 'Pilih fitur?', options: ['Login', 'Dark mode', 'Export'], multi: true, status: 'pending' },
  }));
  dock.render(conv);
  expect(requireElement(dock.el, '.turn-dock-badge').textContent).toBe('Pilih beberapa');
  const opts = dock.el.querySelectorAll('.turn-dock-option');
  click(opts[0]);
  click(opts[2]);
  const multiSubmit = requireElement(dock.el, '.turn-dock-submit');
  expect(multiSubmit.textContent).toBe('Kirim jawaban (2)');
  requireElement(dock.el, '.turn-dock-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await Bun.sleep(0);
  expect(answers.at(-1)).toEqual(['m-multi', 'Login, Export']);

  conv.messages.push(chatMessage({
    id: 'm-stepper', role: 'assistant', status: 'done',
    question: {
      id: 'q-step', prompt: 'Tema?', options: ['Gelap', 'Terang'], status: 'pending',
      items: [
        { prompt: 'Tema?', options: ['Gelap', 'Terang'] },
        { prompt: 'Fitur?', options: ['Chat', 'Export'], multi: true },
      ],
    },
  }));
  dock.render(conv);
  expect(requireElement(dock.el, '.turn-dock-step').textContent).toBe('1 / 2');
  expect(requireElement(dock.el, '.turn-dock-submit').textContent).toBe('Lanjut');
  click(dock.el.querySelectorAll('.turn-dock-option')[0]);
  requireElement(dock.el, '.turn-dock-form').dispatchEvent(new Event('submit', { cancelable: true }));
  expect(requireElement(dock.el, '.turn-dock-step').textContent).toBe('2 / 2');
  expect(dock.el.querySelector('.turn-dock-prev')).not.toBeNull();
  const step2Opts = dock.el.querySelectorAll('.turn-dock-option');
  click(step2Opts[0]);
  click(step2Opts[1]);
  requireElement(dock.el, '.turn-dock-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await Bun.sleep(0);
  expect(answers.at(-1)).toEqual(['m-stepper', '1. Tema?: Gelap\n2. Fitur?: Chat, Export']);
}));

test('worktree pill explains queued tasks and asks move or cancel before using the origin folder', () => withDOM(async () => {
  const calls: [string, 'move' | 'cancel' | undefined][] = [];
  const worktrees = partial<WorktreePillController>({
    queuedInWorktree: () => [{ id: 't1' }, { id: 't2' }],
    originPath: () => '/repo',
    recover: async (_conv, choice, options) => { calls.push([choice, options?.queued]); },
  });
  let menu: Parameters<WorktreePillDeps['popover']['openMenu']>[0] | null = null;
  const popover: WorktreePillDeps['popover'] = { openMenu: options => { menu = options; } };
  const dialogs: WorktreeDialogOptions[] = [];
  const dialog = partial<WorktreePillDeps['dialog']>({ open: options => { dialogs.push(options); } });
  const pill = createWorktreePill({ worktrees, popover, dialog });
  const conv = createConversation({ id: 'recover', projectId: 'p', cwd: '/old/worktree' });
  conv.loaded = true;
  conv.worktree = { path: '/old/worktree', base: 'a'.repeat(40), repo: '/repo' };
  conv.worktreeMissing = true;
  pill.render(conv);
  click(pill.el);
  const pickOrigin = (menu as Parameters<WorktreePillDeps['popover']['openMenu']>[0] | null)?.items.find(item => item.label === 'Pakai folder proyek');
  if (!pickOrigin?.onSelect) throw new Error('Missing origin folder menu item');
  pickOrigin.onSelect();
  await Bun.sleep(0);
  expect(calls).toEqual([]);
  const options = dialogs[0];
  expect(options.title).toBe('Folder worktree hilang');
  expect((options.body ?? []).join(' ')).toContain('2 tugas');
  expect((options.body ?? []).join(' ')).toContain('/repo');
  expect(options.confirmLabel).toBe('Pindahkan 2 tugas ke folder asal');
  expect(options.secondaryLabel).toBe('Batalkan 2 tugas');
  await options.onConfirm?.(false);
  expect(calls).toEqual([['project', 'move']]);
  await options.onSecondary?.();
  expect(calls).toEqual([['project', 'move'], ['project', 'cancel']]);
}));

test('worktree dialog supports a secondary cancel action and closes after it succeeds', () => withDOM(async root => {
  const calls: string[] = [];
  const dialog = createWorktreeDialog(root);
  dialog.open({
    title: 'Folder worktree hilang',
    body: ['Ada 2 tugas.'],
    confirmLabel: 'Pindahkan 2 tugas ke folder asal',
    onConfirm: async () => { calls.push('move'); },
    secondaryLabel: 'Batalkan 2 tugas',
    secondaryDanger: true,
    onSecondary: async () => { calls.push('cancel'); },
  });
  const element = requireElement(root, 'dialog');
  expect(element.open).toBe(true);
  const buttons = requireAll(element, 'button');
  expect(buttons.map(node => node.textContent)).toEqual(['Batal', 'Batalkan 2 tugas', 'Pindahkan 2 tugas ke folder asal']);
  expect(buttons[1].className).toContain('is-danger');
  click(buttons[1]);
  await Bun.sleep(0);
  expect(calls).toEqual(['cancel']);
  expect(element.open).toBe(false);
}));

test('skip answers only the current step; skipping everything closes the question', () => withDOM(async () => {
  const answers: [string, string][] = [];
  const dismissed: string[] = [];
  const dock = createTurnDock({
    onAnswerQuestion: (id, text) => { answers.push([id, text]); return true; },
    onDismissQuestion: id => { dismissed.push(id); },
  });
  const conv = createConversation({ id: 'c-skip' });
  const items = [
    { prompt: 'Warna?', options: ['Merah', 'Biru'] },
    { prompt: 'Bahasa?', options: ['Indonesia', 'Inggris'] },
  ];
  conv.messages.push(chatMessage({
    id: 'm-s', role: 'assistant', status: 'done',
    question: { id: 'q-s', prompt: items[0].prompt, options: items[0].options, items, status: 'pending' },
  }));
  dock.render(conv);
  expect(requireElement(dock.el, '.turn-dock-step').textContent).toBe('1 / 2');
  click(requireElement(dock.el, '.turn-dock-dismiss'));
  expect(requireElement(dock.el, '.turn-dock-step').textContent).toBe('2 / 2');
  expect(answers).toEqual([]);
  click(dock.el.querySelectorAll('.turn-dock-option')[1]);
  requireElement(dock.el, '.turn-dock-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await Bun.sleep(0);
  expect(answers).toEqual([['m-s', '1. Warna?: Dilewati\n2. Bahasa?: Inggris']]);
  expect(dismissed).toEqual([]);

  // A skipped single question closes without starting a new turn.
  const single = createConversation({ id: 'c-skip-1' });
  single.messages.push(chatMessage({ id: 'm-1', role: 'assistant', status: 'done',
    question: { id: 'q-1', prompt: 'Lanjut?', options: ['Ya', 'Tidak'], status: 'pending' } }));
  dock.render(single);
  click(requireElement(dock.el, '.turn-dock-dismiss'));
  await Bun.sleep(0);
  expect(dismissed).toEqual(['m-1']);
  expect(answers).toHaveLength(1);

  // Skipping every step of a multi-question closes it the same way.
  const all = createConversation({ id: 'c-skip-all' });
  all.messages.push(chatMessage({ id: 'm-all', role: 'assistant', status: 'done',
    question: { id: 'q-all', prompt: items[0].prompt, options: items[0].options, items, status: 'pending' } }));
  dock.render(all);
  click(requireElement(dock.el, '.turn-dock-dismiss'));
  click(requireElement(dock.el, '.turn-dock-dismiss'));
  await Bun.sleep(0);
  expect(dismissed).toEqual(['m-1', 'm-all']);
  expect(answers).toHaveLength(1);
}));
