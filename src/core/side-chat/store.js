/**
 * Side chats live only in this session's memory. Nothing here touches SQLite or the disk, and a
 * chat can have at most one side chat.
 */

/**
 * @typedef {{ id: string, role: 'user' | 'assistant', text: string, state: 'done' | 'running' | 'error', agent?: string }} SideMessage
 * @typedef {{ conversationId: string, messages: SideMessage[], busy: boolean }} SideChat
 */

/** Creates the in-memory registry of side chats keyed by conversation ID. */
export function createSideChatStore() {
  /** @type {Map<string, SideChat>} */
  const chats = new Map();
  let sequence = 0;

  return {
    /** @param {string} conversationId @returns {SideChat | null} */
    get(conversationId) {
      return chats.get(conversationId) ?? null;
    },

    /** Returns the chat's single side chat, creating it on first use. @param {string} conversationId */
    open(conversationId) {
      let chat = chats.get(conversationId);
      if (!chat) {
        chat = { conversationId, messages: [], busy: false };
        chats.set(conversationId, chat);
      }
      return chat;
    },

    /**
     * @param {string} conversationId
     * @param {SideMessage['role']} role
     * @param {string} text
     * @param {SideMessage['state']} [state]
     * @returns {SideMessage}
     */
    addMessage(conversationId, role, text, state = 'done') {
      const chat = this.open(conversationId);
      sequence += 1;
      const message = { id: `side-${sequence}`, role, text, state };
      chat.messages.push(message);
      return message;
    },

    /** @param {string} conversationId @param {string} id @param {Partial<SideMessage>} patch */
    updateMessage(conversationId, id, patch) {
      const message = chats.get(conversationId)?.messages.find(item => item.id === id);
      if (message) Object.assign(message, patch);
    },

    /** Drops the side chat and everything in it. @param {string} conversationId */
    close(conversationId) {
      chats.delete(conversationId);
    },
  };
}
