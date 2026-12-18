/**
 * Side chat controller. `/btw <pertanyaan>` in the composer asks a side question; answers stay in memory only.
 */

import { askSideChat, sideChatBlocker } from '../core/side-chat/ask.js';
import { createSideChatStore } from '../core/side-chat/store.js';
import { selectedModel } from './state.js';

/** @returns {string | null} The question after `/btw`, or null when the text is not a side question. */
export function parseBtw(text) {
  const match = /^\/btw(?:\s+|$)/i.exec(text.trim());
  return match ? text.trim().slice(match[0].length).trim() : null;
}

/**
 * @param {{ store: any, getPlatform: () => any, notify?: (message: string, options?: object) => void }} deps
 */
export function createSideChats({ store, getPlatform, notify = () => {} }) {
  const sides = createSideChatStore();
  /** @type {Map<string, AbortController>} */
  const controllers = new Map();

  /** Asks a side question for the chat. Returns true when the text was handled (even if refused). @param {any} conv @param {string} text @param {boolean} [hasAttachments] */
  function ask(conv, text, hasAttachments = false) {
    const question = parseBtw(text);
    if (question === null) return false;
    if (hasAttachments) {
      notify('Side chat belum menerima lampiran. Kirim lampiran sebagai pesan biasa.', { tone: 'warning' });
      return false;
    }
    if (!question) {
      notify('Tulis pertanyaan setelah /btw.', { tone: 'warning' });
      return true;
    }
    const chat = sides.open(conv.id);
    const blocked = sideChatBlocker({
      agent: conv.activeAgent, sessionId: conv.sessions?.[conv.activeAgent], busy: chat.busy,
    });
    if (blocked) {
      notify(blocked, { tone: 'warning' });
      return true;
    }
    const history = chat.messages.map(({ role, text: body, state }) => ({ role, text: body, state }))
      .filter(item => item.state === 'done');
    chat.busy = true;
    sides.addMessage(conv.id, 'user', question);
    const answer = sides.addMessage(conv.id, 'assistant', '', 'running');
    answer.agent = conv.activeAgent;
    store.notify();
    run({ conv, question, history, answer, agent: conv.activeAgent, context: (conv.messages ?? []).map(({ role, text }) => ({ role, text })) });
    return true;
  }

  /** Starts one side answer whose message is already in the chat. */
  function run({ conv, question, history, answer, agent, context }) {
    const selected = selectedModel(store.state, conv);
    const controller = new AbortController();
    controllers.set(conv.id, controller);
    sides.updateMessage(conv.id, answer.id, { state: 'running' });
    void collect(getPlatform(), conv, answer, {
      question, history, controller, agent, context,
      model: selected?.variants?.[conv.activeEffort] ?? selected?.id,
      effort: selected?.efforts.length ? conv.activeEffort : undefined,
    });
  }


  /**
   * Streams the answer into the side message. Only text, error, and done events are used; the fork's
   * session event is ignored so the chat's own session ID never changes.
   */
  async function collect(platform, conv, answer, { question, history, controller, model, effort, agent, context }) {
    const chat = sides.open(conv.id);
    try {
      for await (const event of askSideChat(platform, {
        agent, context, sessionId: conv.sessions?.[agent], cwd: conv.cwd || '~', model, effort, question, history, signal: controller.signal,
      })) {
        if (event.type === 'text') {
          const current = chat.messages.find(item => item.id === answer.id)?.text ?? '';
          sides.updateMessage(conv.id, answer.id, { text: current + event.delta });
        } else if (event.type === 'error') {
          sides.updateMessage(conv.id, answer.id, { state: 'error', text: event.message || 'Side chat gagal menjawab.' });
        } else if (event.type === 'done') {
          const current = chat.messages.find(item => item.id === answer.id);
          if (current?.state === 'running') {
            sides.updateMessage(conv.id, answer.id, { state: event.status === 'success' ? 'done' : 'error', text: current.text || 'Tidak ada jawaban.' });
          }
        }
        store.notify();
      }
    } catch (error) {
      sides.updateMessage(conv.id, answer.id, { state: 'error', text: error instanceof Error ? error.message : 'Side chat gagal menjawab.' });
    } finally {
      const current = chat.messages.find(item => item.id === answer.id);
      if (current?.state === 'running') sides.updateMessage(conv.id, answer.id, { state: 'error', text: 'Side chat dihentikan.' });
      chat.busy = false;
      controllers.delete(conv.id);
      store.notify();
    }
  }

  return {
    /** True when the composer text is a side question (`/btw ...`). @param {string} text */
    handles(text) { return parseBtw(text) !== null; },
    ask,
    /** Side chat for the chat, or null. @param {string} conversationId */
    get: conversationId => sides.get(conversationId),
    /** Stops any running answer and drops the side chat from memory. @param {string} conversationId */
    close(conversationId) {
      controllers.get(conversationId)?.abort();
      sides.close(conversationId);
      store.notify();
    },
  };
}
