// Queued messages of a chat, shared with a paired phone: the Mac side reads and changes the real queue,
// the phone side feeds the same queue strip as the desktop composer.
import { truncate, type RemoteQueueSnapshot } from '../core/remote/conversation-snapshot.js';
import { toAgent } from './remote-browser-draft.js';
import type { Conversation } from './state.js';
import type { QueueStripItem, QueueStripSource } from './task-panel.js';
import { HOLD_LABELS, type HoldReason, type TaskItem, type TaskKind } from './task-queue.js';

export type RemoteQueueAction = 'cancel' | 'send_now' | 'resume' | 'retry_quota';

const ACTIONS: readonly RemoteQueueAction[] = ['cancel', 'send_now', 'resume', 'retry_quota'];
const KINDS: readonly TaskKind[] = ['message', 'answer', 'retry', 'background'];
const MAX_ITEMS = 50;
const MAX_TEXT = 300;

/** The part of the task queue a phone may read and change. */
export interface RemoteQueueHost extends QueueStripSource<TaskItem> {
  cancel: (id: string) => Promise<boolean>;
  sendNow: (id: string) => Promise<boolean>;
  resume: (conversationId: string) => void;
  retryQuota: (conversationId: string) => void;
}

export function toQueueAction(value: unknown): RemoteQueueAction | null {
  return ACTIONS.find(action => action === value) ?? null;
}

/** Undefined when nothing waits, so an idle chat adds nothing to its snapshot. */
export function snapshotQueue(conv: Conversation, queue: RemoteQueueHost): RemoteQueueSnapshot | undefined {
  const waiting = queue.queued(conv.id);
  const added = queue.added?.(conv.id) ?? [];
  if (!waiting.length && !added.length) return undefined;
  const toItem = (item: TaskItem) => ({
    id: item.id, text: truncate(item.titleText, MAX_TEXT), kind: item.kind, agent: item.context.agent,
  });
  return {
    items: [
      ...added.map(item => ({ ...toItem(item), added: true })),
      ...waiting.map(item => ({ ...toItem(item), ...(queue.canAdd?.(conv, item) ? { joinable: true } : {}) })),
    ].slice(0, MAX_ITEMS),
    paused: queue.isPaused(conv.id),
    reason: waiting.length ? queue.holdReason(conv) : '',
  };
}

/** Item IDs are shared by all chats, so the item must belong to the chat the phone named. */
export async function runQueueAction(
  conv: Conversation, queue: RemoteQueueHost, action: RemoteQueueAction, itemId: string,
): Promise<{ ok: boolean; message?: string }> {
  if (action === 'resume') {
    queue.resume(conv.id);
    return { ok: true, message: 'Antrean dilanjutkan.' };
  }
  if (action === 'retry_quota') {
    queue.retryQuota(conv.id);
    return { ok: true, message: 'Antrean dicoba lagi.' };
  }
  const item = queue.queued(conv.id).find(entry => entry.id === itemId);
  if (!item) return { ok: false, message: 'Pesan ini sudah tidak ada di antrean.' };
  if (action === 'cancel') {
    return await queue.cancel(item.id)
      ? { ok: true, message: 'Pesan antrean dibatalkan.' }
      : { ok: false, message: 'Pesan antrean belum bisa dibatalkan.' };
  }
  if (item.kind === 'background') return { ok: false, message: 'Tugas latar belakang tidak bisa dikirim sekarang.' };
  return await queue.sendNow(item.id)
    ? { ok: true, message: 'Pesan antrean dikirim.' }
    : { ok: false, message: 'Pesan antrean belum bisa dikirim sekarang.' };
}

export interface PhoneQueueItem extends QueueStripItem {
  joinable: boolean;
}

function toReason(value: string): HoldReason {
  return value in HOLD_LABELS ? value as HoldReason : '';
}

/** Read a received queue the way the desktop strip reads the live one. */
export function phoneQueueSource(snapshot: RemoteQueueSnapshot | undefined): QueueStripSource<PhoneQueueItem> {
  const pick = (added: boolean) => (snapshot?.items ?? []).filter(item => Boolean(item.added) === added).map(item => ({
    id: item.id, titleText: item.text, joinable: Boolean(item.joinable),
    kind: KINDS.find(kind => kind === item.kind) ?? 'message',
    context: { agent: toAgent(item.agent) ?? 'claude' as const },
  }));
  return {
    queued: () => pick(false),
    added: () => pick(true),
    isPaused: () => snapshot?.paused ?? false,
    holdReason: () => toReason(snapshot?.reason ?? ''),
    canAdd: (_conv, item) => item.joinable,
  };
}
