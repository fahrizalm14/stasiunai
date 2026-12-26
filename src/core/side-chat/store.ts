/**
 * Side chats live only in this session's memory. Nothing here touches SQLite or the disk, and a
 * chat can have at most one side chat.
 */

export interface SideMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  state: 'done' | 'running' | 'error';
  agent?: string;
}

export interface SideChat {
  conversationId: string;
  messages: SideMessage[];
  busy: boolean;
}

export interface SideChatStore {
  get: (conversationId: string) => SideChat | null;
  /** Returns the chat's single side chat, creating it on first use. */
  open: (conversationId: string) => SideChat;
  addMessage: (conversationId: string, role: SideMessage['role'], text: string, state?: SideMessage['state']) => SideMessage;
  updateMessage: (conversationId: string, id: string, patch: Partial<SideMessage>) => void;
  /** Drops the side chat and everything in it. */
  close: (conversationId: string) => void;
}

/** Creates the in-memory registry of side chats keyed by conversation ID. */
export function createSideChatStore(): SideChatStore {
  const chats = new Map<string, SideChat>();
  let sequence = 0;

  function open(conversationId: string): SideChat {
    let chat = chats.get(conversationId);
    if (!chat) {
      chat = { conversationId, messages: [], busy: false };
      chats.set(conversationId, chat);
    }
    return chat;
  }

  return {
    get(conversationId) {
      return chats.get(conversationId) ?? null;
    },

    open,

    addMessage(conversationId, role, text, state = 'done') {
      const chat = open(conversationId);
      sequence += 1;
      const message: SideMessage = { id: `side-${sequence}`, role, text, state };
      chat.messages.push(message);
      return message;
    },

    updateMessage(conversationId, id, patch) {
      const message = chats.get(conversationId)?.messages.find(item => item.id === id);
      if (message) Object.assign(message, patch);
    },

    close(conversationId) {
      chats.delete(conversationId);
    },
  };
}
