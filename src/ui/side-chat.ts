/**
 * Side chat controller. `/btw <pertanyaan>` in the composer asks a side question; answers stay in memory only.
 */

import { askSideChat, sideChatBlocker, type ContextItem, type SideHistoryItem } from '../core/side-chat/ask.js';
import { createSideChatStore, type SideChat, type SideMessage } from '../core/side-chat/store.js';
import type { Platform } from '../platform/contract.js';
import { selectedModel, type AgentId, type Conversation, type Store } from './state.js';

export interface SideChatsDeps {
  store: Store;
  getPlatform: () => Platform | null;
  notify?: (message: string, options?: { tone?: string }) => void;
}

export interface SideChats {
  handles(text: string): boolean;
  ask(conv: Conversation, text: string, hasAttachments?: boolean): boolean;
  get(conversationId: string): SideChat | null;
  close(conversationId: string): void;
}

/** @returns The question after `/btw`, or null when the text is not a side question. */
export function parseBtw(text: string): string | null {
  const match = /^\/btw(?:\s+|$)/i.exec(text.trim());
  return match ? text.trim().slice(match[0].length).trim() : null;
}

interface SideRun {
  conv: Conversation;
  question: string;
  history: SideHistoryItem[];
  answer: SideMessage;
  agent: AgentId;
  context: ContextItem[];
}

export function createSideChats({ store, getPlatform, notify = () => {} }: SideChatsDeps): SideChats {
  const sides = createSideChatStore();
  const controllers = new Map<string, AbortController>();

  /** Asks a side question for the chat. Returns true when the text was handled (even if refused). */
  function ask(conv: Conversation, text: string, hasAttachments = false): boolean {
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
    const history: SideHistoryItem[] = chat.messages
      .filter(item => item.state === 'done')
      .map(({ role, text: body }) => ({ role, text: body }));
    chat.busy = true;
    sides.addMessage(conv.id, 'user', question);
    const answer = sides.addMessage(conv.id, 'assistant', '', 'running');
    answer.agent = conv.activeAgent;
    store.notify();
    run({
      conv, question, history, answer, agent: conv.activeAgent,
      context: (conv.messages ?? []).map(({ role, text }) => ({ role, text })),
    });
    return true;
  }

  /** Starts one side answer whose message is already in the chat. */
  function run({ conv, question, history, answer, agent, context }: SideRun): void {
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
  async function collect(
    platform: Platform | null,
    conv: Conversation,
    answer: SideMessage,
    { question, history, controller, model, effort, agent, context }: {
      question: string;
      history: SideHistoryItem[];
      controller: AbortController;
      model?: string;
      effort?: string;
      agent: AgentId;
      context: ContextItem[];
    },
  ): Promise<void> {
    const chat = sides.open(conv.id);
    try {
      // sideChatBlocker has already refused the question when no session exists, so this ID is set here.
      for await (const event of askSideChat(platform!, {
        agent, context, sessionId: conv.sessions?.[agent] ?? '', cwd: conv.cwd || '~', model, effort, question, history, signal: controller.signal,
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
      if (controllers.get(conv.id) === controller) controllers.delete(conv.id);
      store.notify();
    }
  }

  return {
    /** True when the composer text is a side question (`/btw ...`). */
    handles(text: string): boolean { return parseBtw(text) !== null; },
    ask,
    /** Side chat for the chat, or null. */
    get: conversationId => sides.get(conversationId),
    /** Stops any running answer and drops the side chat from memory. */
    close(conversationId: string): void {
      controllers.get(conversationId)?.abort();
      sides.close(conversationId);
      store.notify();
    },
  };
}
