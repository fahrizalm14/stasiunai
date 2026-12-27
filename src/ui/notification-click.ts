import type { Store } from './state.js';

export function openNotificationChat(
  state: Store['state'],
  id: unknown,
  select: (id: string) => void,
  toast: (message: string) => void,
) {
  if (typeof id !== 'string' || !id) return;
  const available = state.conversations.some(chat => chat.id === id && !chat.archived && !chat.deleting)
    || state.archivedConversationRows.some(row => row.id === id);
  if (available) select(id);
  else toast('Chat sudah tidak tersedia.');
}
