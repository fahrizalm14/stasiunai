// Per-session background tasks for the workspace panel and queued messages for the composer.

import { getAgentLabel } from './agents.js';
import { createIcon } from './icons.js';
import { HOLD_LABELS } from './task-queue.js';
import { activeTurnPrompt } from './turn-dock.js';

/** @typedef {ReturnType<typeof import('./task-queue.js').createTaskQueue>} TaskQueue */

/** @param {string} tag @param {string} [className] @param {string} [text] */
function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** @param {string} text @param {() => void} onClick @param {string} className */
function button(text, onClick, className) {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', event => {
    event.stopPropagation();
    onClick();
  });
  return node;
}

/**
 * Status of one chat, or null when it has nothing running, queued, or waiting.
 * @param {import('./state.js').Conversation} conv @param {TaskQueue} queue
 */
export function taskStatus(conv, queue) {
  const queued = queue.queued(conv.id).length;
  if (conv.running) {
    const last = conv.messages.findLast(message => message.role === 'assistant');
    return { label: `${getAgentLabel(last?.agent ?? conv.activeAgent)} bekerja`, tone: 'running', queued };
  }
  if (queue.hasQuestion(conv.id)) return { label: 'Butuh jawaban', tone: 'question', queued };
  if (queue.interruptedFor(conv.id).length) return { label: 'Terputus', tone: 'interrupted', queued };
  if (!queued) return null;
  const reason = queue.holdReason(conv);
  return { label: reason ? HOLD_LABELS[reason] : 'Mengantre', tone: reason === 'paused' ? 'paused' : 'queued', queued };
}

/** @param {import('./state.js').Conversation} conv @param {TaskQueue} queue */
export function sidebarConversationStatus(conv, queue) {
  const status = taskStatus(conv, queue);
  const prompt = activeTurnPrompt(conv);
  // A permission request outranks the running pulse: the turn cannot continue until it is answered.
  if (prompt?.kind === 'approval') return { label: 'Butuh izin', tone: 'approval', queued: status?.queued ?? 0 };
  if (status?.tone === 'running' || status?.tone === 'question') return status;
  if (prompt?.kind === 'question') return { label: 'Butuh jawaban', tone: 'question', queued: status?.queued ?? 0 };
  if (prompt?.kind === 'network') return { label: 'Koneksi gagal', tone: 'blocked', queued: status?.queued ?? 0 };
  if (prompt?.kind === 'blocked') return { label: 'Terblokir oleh izin', tone: 'blocked', queued: status?.queued ?? 0 };
  return status;
}

/**
 * Background Task tab: only steps flagged `background` by the adapters. Foreground turns stay in the chat.
 * @typedef {{
 *   stopTurn?: (conv: import('./state.js').Conversation, message: import('./state.js').ChatMessage) => void,
 *   canStop?: (conv: import('./state.js').Conversation, task: {messageId: string, step: import('./state.js').AgentStep}) => boolean,
 *   stop?: (conv: import('./state.js').Conversation, task: {messageId: string, step: import('./state.js').AgentStep}) => Promise<unknown> | unknown,
 *   survivesClose?: () => boolean,
 * }} TaskControls
 * @param {HTMLElement} view
 * @param {(messageId: string, stepId?: string) => void} revealMessage
 * @param {(() => ReturnType<typeof import('../core/background-work.js').createBackgroundWork> | null) | null} [getBackgroundWork]
 * @param {TaskControls} [controls] Per-task stop support; without it running rows explain why they cannot be stopped.
 */
export function createTasksTab(view, revealMessage, getBackgroundWork = null, controls = {}) {
  const section = el('section', 'panel-launcher');
  const heading = el('h2', 'panel-launch-heading', 'Background Task');
  const list = el('div', 'panel-launch-tools');
  const empty = el('p', 'panel-status-msg', 'Belum ada pekerjaan latar belakang di chat ini.');
  const limit = el('p', 'panel-status-msg panel-task-limit',
    'Menutup atau me-reload jendela menghentikan giliran yang sedang berjalan.');
  const turns = el('div', 'panel-launch-tools');
  section.append(heading, turns, list, empty, limit);
  view.append(section);
  const rows = new Map();
  let lastConversation;
  let lastTurnKey;

  /** @param {import('./state.js').Conversation | null} conv @param {import('./state.js').AgentStep} step */
  function statusFor(conv, step) {
    if (step.backgroundInterrupted) return 'Status tidak tersedia';
    if (step.state !== 'running') return step.state === 'done' ? 'Selesai' : 'Gagal';
    // Live background steps are only "Berjalan" while the same in-memory owner is alive.
    const work = getBackgroundWork?.() ?? null;
    if (work && !work.hasStep(conv?.id ?? '', step)) return 'Status tidak tersedia';
    return 'Berjalan';
  }

  /** @param {string} id */
  function createRow(id) {
    const node = el('div', 'panel-task-item');
    const main = button('', () => revealMessage(row.task.messageId, String(row.task.step.id ?? '')), 'panel-launch-row');
    const title = el('span', 'panel-launch-label');
    const status = el('span', 'panel-launch-status');
    main.append(createIcon('file', { size: 16 }), title, status, createIcon('chevron-right', { size: 13 }));
    const actions = el('div', 'panel-task-actions');
    const note = el('span', 'panel-task-note', 'Belum dapat dihentikan sendiri.');
    const stop = button('Hentikan', () => stopTask(row), 'panel-task-stop');
    actions.append(note, stop);
    node.append(main, actions);
    const row = { id, node, main, title, status, actions, note, stop, task: null, conv: null, stopping: false };
    return row;
  }

  /** Stop exactly the task this row was created for, never another row or the parent turn. */
  async function stopTask(row) {
    const { task, conv } = row;
    if (row.stopping || !task || !conv || !controls.stop) return;
    row.stopping = true;
    syncActions(row, 'Berjalan');
    try {
      await controls.stop(conv, task);
    } finally {
      // The next render shows the result from the shared step state; only the local flag is cleared here.
      row.stopping = false;
      syncActions(row, statusFor(row.conv, row.task.step));
    }
  }

  function syncActions(row, status) {
    const live = status === 'Berjalan';
    const stoppable = live && Boolean(controls.stop) && (controls.canStop?.(row.conv, row.task) ?? true);
    row.actions.hidden = !live;
    row.note.hidden = !live || stoppable;
    row.stop.hidden = !stoppable;
    row.stop.disabled = row.stopping;
    const label = row.stopping ? 'Menghentikan…' : 'Hentikan';
    if (row.stop.textContent !== label) row.stop.textContent = label;
    row.stop.setAttribute('aria-label', `${label} ${row.task.step.title}`);
  }

  /** @param {import('./state.js').Conversation | null} conv */
  function render(conv) {
    const tasks = (conv?.messages ?? []).flatMap(message => (message.steps ?? [])
      .filter(step => step.background)
      .map(step => ({ id: `${message.id}:${step.id}`, messageId: message.id, step })));
    const currentIds = new Set(tasks.map(task => task.id));
    for (const [id, row] of rows) {
      if (currentIds.has(id)) continue;
      row.node.remove();
      rows.delete(id);
    }
    const backgroundTurns = conv?.messages?.filter(message => message.backgroundTurn) ?? [];
    const liveTurn = message => conv.running && message.status === 'streaming';
    const turnKey = JSON.stringify(backgroundTurns.map(message => [message.id, message.status, liveTurn(message)]));
    if (conv !== lastConversation || turnKey !== lastTurnKey) {
      lastConversation = conv;
      lastTurnKey = turnKey;
      turns.replaceChildren(...backgroundTurns.map(message => {
        const node = el('div', 'panel-task-item');
        const status = liveTurn(message) ? 'Berjalan' : ({
          stopped: 'Dihentikan', done: 'Selesai', error: 'Gagal',
        }[message.status] ?? 'Terputus');
        node.append(button(`Giliran ${getAgentLabel(message.agent)} · ${status}`,
          () => revealMessage(message.id), 'panel-launch-row'));
        if (liveTurn(message) && controls.stopTurn) {
          node.append(button('Hentikan giliran', () => controls.stopTurn(conv, message), 'panel-task-stop'));
        }
        return node;
      }));
    }
    empty.hidden = tasks.length + backgroundTurns.length > 0;
    // Only hosts whose processes outlive the window (the bridge) may omit the limit note.
    limit.hidden = Boolean(controls.survivesClose?.());
    let running = backgroundTurns.filter(liveTurn).length;
    for (const task of tasks) {
      let row = rows.get(task.id);
      if (!row) {
        row = createRow(task.id);
        rows.set(task.id, row);
        list.append(row.node);
      }
      row.task = task;
      row.conv = conv;
      const { title } = task.step;
      const status = statusFor(conv, task.step);
      if (status === 'Berjalan') running += 1;
      else row.stopping = false;
      if (row.title.textContent !== title) row.title.textContent = title;
      if (row.status.textContent !== status) row.status.textContent = status;
      row.main.title = `${title}\n${status}`;
      syncActions(row, status);
    }
    return running;
  }

  return { render };
}

/** @param {Parameters<typeof createIcon>[0]} icon @param {string} label @param {() => void} onClick */
function iconButton(icon, label, onClick) {
  const node = el('button', 'composer-queue-btn');
  node.type = 'button';
  node.title = label;
  node.setAttribute('aria-label', label);
  node.append(createIcon(icon, { size: 14 }));
  node.addEventListener('click', event => {
    event.stopPropagation();
    onClick();
  });
  return node;
}

/**
 * Queued messages of the active chat, shown at the top of the composer card.
 * Each row can be sent now (stopping the running turn) or cancelled.
 * @param {{ onCancel: (id: string) => void, onSendNow?: (id: string) => void,
 *   onResume: (conversationId: string) => void, onRetryQuota?: (conversationId: string) => void,
 *   shouldOfferWorktree?: (conv: import('./state.js').Conversation) => boolean,
 *   onWorktree?: (conversationId: string) => void, onWait?: (conversationId: string) => void }} handlers
 */
export function createQueueStrip(handlers) {
  const strip = el('div', 'composer-queue');
  strip.hidden = true;
  strip.setAttribute('aria-label', 'Pesan mengantre');
  let lastKey = '';

  /** @param {import('./state.js').Conversation} conv @param {TaskQueue} queue */
  function render(conv, queue) {
    const items = queue.queued(conv.id);
    const added = queue.added?.(conv.id) ?? [];
    const paused = queue.isPaused(conv.id);
    const reason = items.length ? queue.holdReason(conv) : '';
    const joinable = items.map(item => Boolean(queue.canAdd?.(conv, item)));
    const offer = reason === 'folder' && Boolean(handlers.shouldOfferWorktree?.(conv));
    const key = JSON.stringify([conv.id, items.map(item => [item.id, item.titleText]), added.map(item => item.id),
      paused, reason, joinable, conv.running, offer]);
    if (key === lastKey) return;
    lastKey = key;
    strip.hidden = !items.length && !added.length;
    if (strip.hidden) return strip.replaceChildren();
    const children = [];
    // The normal case (agent still working) needs no note: the rows already say "next".
    if (reason && reason !== 'running') {
      const note = el('div', 'composer-queue-note');
      note.append(createIcon('info', { size: 13 }),
        el('span', '', offer ? 'Folder ini sedang dipakai chat lain.' : HOLD_LABELS[reason]));
      if (offer) {
        note.append(button('Jalankan di worktree baru', () => handlers.onWorktree?.(conv.id), 'composer-queue-link'));
        note.append(button('Tunggu', () => handlers.onWait?.(conv.id), 'composer-queue-link'));
      }
      if (paused) note.append(button('Lanjutkan', () => handlers.onResume(conv.id), 'composer-queue-link'));
      if (reason === 'quota') note.append(button('Coba lagi', () => handlers.onRetryQuota?.(conv.id), 'composer-queue-link'));
      children.push(note);
    }
    const list = el('ol', 'composer-queue-list');
    for (const item of added) {
      const row = el('li', 'composer-queue-item is-added');
      const text = el('span', 'composer-queue-text', item.titleText);
      text.title = item.titleText;
      row.append(createIcon('corner-down-right', { size: 13, className: 'composer-queue-icon' }), text,
        el('span', 'composer-queue-state', 'Dibaca setelah langkah ini'));
      list.append(row);
    }
    items.forEach((item, index) => {
      const row = el('li', 'composer-queue-item');
      const text = el('span', 'composer-queue-text', item.kind === 'answer' ? `Jawaban: ${item.titleText}` : item.titleText);
      text.title = `${item.titleText}\n${getAgentLabel(item.context.agent)}`;
      row.append(createIcon('corner-down-right', { size: 13, className: 'composer-queue-icon' }), text);
      if (handlers.onSendNow) {
        const label = !conv.running ? 'Kirim sekarang'
          : joinable[index] ? 'Sisipkan ke giliran ini' : 'Hentikan giliran ini dan kirim';
        row.append(iconButton(joinable[index] || !conv.running ? 'arrow-up' : 'square', label,
          () => handlers.onSendNow?.(item.id)));
      }
      row.append(iconButton('x', 'Batalkan pesan ini', () => handlers.onCancel(item.id)));
      list.append(row);
    });
    children.push(list);
    strip.replaceChildren(...children);
  }

  return { el: strip, render };
}
