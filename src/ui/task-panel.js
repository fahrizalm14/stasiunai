// Background task views: per-chat status for the sidebar rows, and the queued messages inside the composer card.

import { getAgentLabel } from './agents.js';
import { createIcon } from './icons.js';
import { HOLD_LABELS } from './task-queue.js';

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
 * Status of one chat for its sidebar row, or null when it has nothing running, queued, or waiting.
 * @param {import('./state.js').Conversation} conv @param {TaskQueue} queue
 */
export function taskStatus(conv, queue) {
  const queued = queue.queued(conv.id).length;
  const last = conv.messages.findLast(message => message.role === 'assistant');
  if (conv.running) return { label: `${getAgentLabel(last?.agent ?? conv.activeAgent)} bekerja`, tone: 'running', queued };
  if (queue.hasQuestion(conv.id)) return { label: 'Butuh jawaban', tone: 'question', queued };
  if (queue.interruptedFor(conv.id).length) return { label: 'Terputus', tone: 'interrupted', queued };
  if (!queued) return null;
  const reason = queue.holdReason(conv);
  return { label: reason ? HOLD_LABELS[reason] : 'Mengantre', tone: reason === 'paused' ? 'paused' : 'queued', queued };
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
 *   onResume: (conversationId: string) => void, onRetryQuota?: (conversationId: string) => void }} handlers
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
    const key = JSON.stringify([conv.id, items.map(item => [item.id, item.titleText]), added.map(item => item.id),
      paused, reason, joinable, conv.running]);
    if (key === lastKey) return;
    lastKey = key;
    strip.hidden = !items.length && !added.length;
    if (strip.hidden) return strip.replaceChildren();
    const children = [];
    // The normal case (agent still working) needs no note: the rows already say "next".
    if (reason && reason !== 'running') {
      const note = el('div', 'composer-queue-note');
      note.append(createIcon('info', { size: 13 }), el('span', '', HOLD_LABELS[reason]));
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
