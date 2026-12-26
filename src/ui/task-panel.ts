// Per-session background tasks for the workspace panel and queued messages for the composer.

import { getAgentLabel } from './agents.js';
import { createIcon } from './icons.js';
import { easeHeight } from './motion.js';
import { createDotMatrix } from './spinner.js';
import { HOLD_LABELS } from './task-queue.js';
import { activeTurnPrompt } from './turn-dock.js';

/** @typedef {ReturnType<typeof import('./task-queue.js').createTaskQueue>} TaskQueue */

/** @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {string} [className] @param {string} [text]
 * @returns {HTMLElementTagNameMap[K]} */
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
  view.className = 'panel-tab-view panel-tasks';

  const toolbar = el('div', 'panel-toolbar');
  const heading = el('h2', 'panel-toolbar-title', 'Background Task');
  const counter = el('span', 'panel-tasks-count');
  toolbar.append(heading, counter);

  const body = el('div', 'panel-tasks-body');

  const turnsSection = el('section', 'panel-tasks-section');
  const turnsHeading = el('h3', 'panel-tasks-section-title', 'Giliran aktif');
  const turns = el('div', 'panel-task-list');
  turnsSection.append(turnsHeading, turns);

  const stepsSection = el('section', 'panel-tasks-section');
  const stepsHeading = el('h3', 'panel-tasks-section-title', 'Subagen & perintah');
  const list = el('div', 'panel-task-list');
  stepsSection.append(stepsHeading, list);

  const empty = el('div', 'panel-empty panel-tasks-empty');
  empty.append(createIcon('cpu', { size: 22 }),
    el('p', 'panel-tasks-empty-title', 'Belum ada pekerjaan latar belakang di chat ini.'),
    el('p', 'panel-tasks-empty-hint', 'Subagen atau perintah yang berjalan di latar belakang muncul di sini.'));
  empty.hidden = true;

  const limit = el('p', 'panel-task-limit');
  limit.append(createIcon('info', { size: 13 }),
    el('span', '', 'Menutup atau me-reload jendela menghentikan giliran yang sedang berjalan.'));

  body.append(turnsSection, stepsSection, empty, limit);
  view.replaceChildren(toolbar, body);

  const rows = new Map();
  let detailSeq = 0;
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

  /** Tone used by the row icon and status text. @param {string} status */
  function toneFor(status) {
    if (status === 'Berjalan') return 'running';
    if (status === 'Selesai') return 'done';
    if (status === 'Gagal') return 'error';
    return 'unavailable';
  }

  /** @param {HTMLElement} slot @param {string} tone */
  function syncStatusIcon(slot, tone) {
    if (slot.dataset.state === tone) return;
    slot.dataset.state = tone;
    slot.replaceChildren(tone === 'running' ? createDotMatrix()
      : createIcon(tone === 'done' ? 'check-circle' : tone === 'error' ? 'alert-circle' : 'clock', { size: 14 }));
  }

  /** @param {string} id */
  function createRow(id) {
    const node = el('div', 'panel-task-item');
    node.dataset.state = 'running';
    const main = button('', () => setExpanded(row, !row.expanded), 'panel-launch-row panel-task-main');
    main.setAttribute('aria-expanded', 'false');
    const icon = el('span', 'panel-task-status-icon');
    const title = el('span', 'panel-launch-label panel-task-title');
    const status = el('span', 'panel-launch-status panel-task-status');
    main.append(icon, title, status, createIcon('chevron-right', { size: 13, className: 'panel-task-chevron' }));
    const actions = el('div', 'panel-task-actions');
    const note = el('span', 'panel-task-note', 'Belum dapat dihentikan sendiri.');
    const stop = button('Hentikan', () => stopTask(row), 'panel-task-stop');
    actions.append(note, stop);
    // The accordion body: latest output of the step plus the way back to its chat message.
    const detail = el('div', 'panel-task-detail');
    detail.id = `panel-task-detail-${detailSeq++}`;
    detail.hidden = true;
    main.setAttribute('aria-controls', detail.id);
    const detailText = el('pre', 'panel-task-detail-text');
    const openChat = el('button', 'panel-task-open-chat');
    openChat.type = 'button';
    openChat.append(createIcon('message', { size: 13 }), el('span', '', 'Buka di chat'));
    openChat.addEventListener('click', () => revealMessage(row.task.messageId, String(row.task.step.id ?? '')));
    detail.append(detailText, openChat);
    node.append(main, actions);
    const row = {
      id, node, main, icon, title, status, actions, note, stop, detail, detailText, openChat,
      task: null, conv: null, stopping: false, expanded: false,
    };
    return row;
  }

  /** Open or close one row; only one accordion stays open at a time. */
  function setExpanded(row, expanded) {
    if (row.expanded === expanded) return;
    row.expanded = expanded;
    row.main.setAttribute('aria-expanded', String(expanded));
    row.detail.hidden = !expanded;
    if (!expanded) {
      row.detail.remove();
      return;
    }
    for (const other of rows.values()) if (other !== row) setExpanded(other, false);
    row.node.append(row.detail);
    syncDetail(row);
  }

  /** Latest stored output of the row's step, kept current while the accordion is open. */
  function syncDetail(row) {
    const detail = typeof row.task?.step.detail === 'string' ? row.task.step.detail.trim() : '';
    const text = detail || 'Tidak ada keluaran tersimpan untuk langkah ini.';
    if (row.detailText.textContent !== text) row.detailText.textContent = text;
    row.detailText.classList.toggle('is-empty', !detail);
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

  /**
   * One row for a live foreground turn. The turn itself stays in the chat; this is only its status
   * and stop control while it runs.
   * @param {import('./state.js').Conversation} conv
   * @param {import('./state.js').ChatMessage} message
   */
  function turnRow(conv, message) {
    const node = el('div', 'panel-task-item panel-task-turn');
    node.dataset.state = 'running';
    const main = button('', () => revealMessage(message.id), 'panel-launch-row panel-task-main');
    const icon = el('span', 'panel-task-status-icon');
    syncStatusIcon(icon, 'running');
    const title = el('span', 'panel-launch-label panel-task-title', `Giliran ${getAgentLabel(message.agent)}`);
    const status = el('span', 'panel-launch-status panel-task-status', 'Berjalan');
    main.append(icon, title, status, createIcon('chevron-right', { size: 13, className: 'panel-task-chevron' }));
    node.append(main);
    if (controls.stopTurn) {
      const stop = iconButton('square', 'Hentikan giliran', () => controls.stopTurn(conv, message));
      stop.classList.add('panel-task-stop', 'panel-task-stop-icon');
      node.append(stop);
    }
    return node;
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
    const liveTurns = conv?.running ? conv.messages.filter(message => message.role === 'assistant' && message.status === 'streaming') : [];
    const liveTurn = message => conv.running && message.status === 'streaming';
    const turnKey = JSON.stringify(liveTurns.map(message => [message.id, message.status, liveTurn(message)]));
    if (conv !== lastConversation || turnKey !== lastTurnKey) {
      lastConversation = conv;
      lastTurnKey = turnKey;
      turns.replaceChildren(...liveTurns.map(message => turnRow(conv, message)));
      turnsSection.hidden = !liveTurns.length;
    }
    empty.hidden = tasks.length + liveTurns.length > 0;
    stepsSection.hidden = !tasks.length;
    // Only hosts whose processes outlive the window (the bridge) may omit the limit note.
    limit.hidden = Boolean(controls.survivesClose?.());
    let running = liveTurns.filter(liveTurn).length;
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
      const tone = toneFor(status);
      const previousTone = row.node.dataset.state;
      if (status === 'Berjalan') running += 1;
      else row.stopping = false;
      if (previousTone !== tone) row.node.dataset.state = tone;
      syncStatusIcon(row.icon, tone);
      if (row.title.textContent !== title) row.title.textContent = title;
      if (row.status.textContent !== status) row.status.textContent = status;
      row.main.title = `${title}\n${status}`;
      syncActions(row, status);
      if (row.expanded) syncDetail(row);
    }
    counter.textContent = running ? `${running} berjalan` : tasks.length ? `${tasks.length} tugas` : '';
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
  let lastConv;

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
    const sameChat = lastConv === conv;
    lastConv = conv;
    const apply = children => {
      strip.hidden = !children.length;
      strip.replaceChildren(...children);
    };
    const show = children => (sameChat ? easeHeight(strip.closest?.('.composer-surface'), () => apply(children)) : apply(children));
    if (!items.length && !added.length) return show([]);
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
      const isBackground = item.kind === 'background';
      const prefix = item.kind === 'answer' ? 'Jawaban: ' : isBackground ? 'Latar belakang: ' : '';
      const text = el('span', 'composer-queue-text', `${prefix}${item.titleText}`);
      text.title = `${item.titleText}\n${getAgentLabel(item.context.agent)}`;
      row.append(createIcon(isBackground ? 'cpu' : 'corner-down-right', { size: 13, className: 'composer-queue-icon' }), text);
      if (handlers.onSendNow && !isBackground) {
        const label = !conv.running ? 'Kirim sekarang'
          : joinable[index] ? 'Sisipkan ke giliran ini' : 'Hentikan giliran ini dan kirim';
        row.append(iconButton(joinable[index] || !conv.running ? 'arrow-up' : 'square', label,
          () => handlers.onSendNow?.(item.id)));
      }
      row.append(iconButton('x', 'Batalkan pesan ini', () => handlers.onCancel(item.id)));
      list.append(row);
    });
    children.push(list);
    show(children);
  }

  return { el: strip, render };
}
