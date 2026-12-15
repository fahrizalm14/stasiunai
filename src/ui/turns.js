import { startAgentTurn } from './agents.js';
import { nextId, canSend, canSendTurn, selectedModel } from './state.js';

/**
 * Derive a short conversation title from the first user message.
 * @param {string} text
 * @returns {string}
 */
function summarizeTitle(text) {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (!singleLine) return 'Percakapan baru';
  return singleLine.length > 44 ? `${singleLine.slice(0, 44)}…` : singleLine;
}

/**
 * Upsert an agent step event into the assistant message's steps array.
 * @param {import('./state.js').AgentStep[]} steps
 * @param {any} event
 */
function applyStepEvent(steps, event) {
  const title = String(event.title || 'Langkah');
  const detail = String(event.detail || '');
  const kind = event.kind || 'tool';
  const state = String(event.state || 'done');

  // Update the latest running step with the same kind+title, otherwise append
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (steps[i].state === 'running' && steps[i].title === title && steps[i].kind === kind) {
      steps[i] = { ...steps[i], detail: detail || steps[i].detail, state };
      return;
    }
  }
  steps.push({ id: nextId('step'), kind, title, detail, state });
}

const genericError = () => ({ message: 'Agen gagal menyelesaikan permintaan.' });

export function createChatTurns({
  store, getPlatform, getChats = () => null, onRunningChange = () => {},
  onTurnSettled = () => {}, onLimit = () => {}, scheduleFrame = requestAnimationFrame,
  startTurn = startAgentTurn,
}) {
  /** @type {Map<import('./state.js').Conversation, AbortController>} */
  const controllers = new Map();

  function send(prompt, retryContext) {
    const conv = store.getActiveConversation();
    const platform = getPlatform();
    if (!platform || !canSend(store.state) || !conv.loaded || conv.archived || controllers.has(conv) || !prompt.trim()) return false;
    if (!retryContext && !canSendTurn(store.state, conv)) return false;

    const agent = conv.activeAgent;
    const selected = selectedModel(store.state, conv);
    const context = retryContext ?? {
      agent, prompt, cwd: conv.cwd || '~', model: selected?.variants?.[conv.activeEffort] ?? selected?.id,
      modelVariants: selected?.variants,
      effort: selected?.efforts.length ? conv.activeEffort : undefined,
      permission: conv.activePermission, sessionId: conv.sessions[agent],
      ...(agent === 'agy' && conv.remote ? { remote: true } : {}),
    };
    const controller = new AbortController();
    controllers.set(conv, controller);
    conv.running = true;
    void run(conv, platform, context, controller, Boolean(retryContext));
    return true;
  }

  async function run(conv, platform, context, controller, isRetry) {
    const { agent, prompt, model, effort, ...options } = context;
    if (conv.lastMessageAgent && conv.lastMessageAgent !== agent) {
      conv.messages.push({
        id: nextId('div'), role: 'divider', createdAt: Date.now(),
        fromAgent: conv.lastMessageAgent, toAgent: agent, toModel: model,
      });
    }
    const chats = getChats();
    // The store records a user row for each attempt. Keep the visible history in sync.
    if (!isRetry || chats) {
      if (!conv.messages.length && !conv.customTitle) conv.title = summarizeTitle(prompt);
      conv.messages.push({ id: nextId('usr'), role: 'user', createdAt: Date.now(), text: prompt });
    }
    const startedAt = Date.now();
    /** @type {import('./state.js').ChatMessage} */
    const message = {
      id: nextId('ast'), role: 'assistant', createdAt: startedAt, startedAt,
      agent, model, effort, text: '', steps: [], status: 'streaming', retryContext: context,
    };
    conv.messages.push(message);
    conv.lastMessageAgent = agent;
    conv.updatedAt = Date.now();

    let framePending = false;
    function scheduleNotify() {
      if (framePending) return;
      framePending = true;
      scheduleFrame(() => {
        framePending = false;
        store.notify();
      });
    }

    function markSaveError() {
      conv.localHistory = true;
      const notes = (message.notes ??= []);
      if (!notes.includes('Gagal menyimpan')) {
        notes.push('Gagal menyimpan');
        scheduleNotify();
      }
    }

    /** @type {any} */
    let persistedTurn = null;
    let sawDone = false;

    /** @param {any} event */
    function persistEvent(event) {
      if (!persistedTurn || !event) return;
      try {
        return Promise.resolve(chats.recordEvent(persistedTurn, event)).catch(markSaveError);
      } catch {
        markSaveError();
      }
    }

    try {
      onRunningChange();
      store.notify();

      if (chats) {
        try {
          if (!conv.persisted) {
            conv.creating = (async () => {
              const created = await chats.create({
                projectId: conv.projectId, title: conv.title, ...(conv.pinned ? { pinned: true } : {}),
              });
              const oldId = conv.id;
              conv.id = created.id;
              conv.persisted = true;
              store.state.conversations = store.state.conversations.filter(item => item === conv || item.id !== created.id);
              if (store.state.activeConversationId === oldId) store.state.activeConversationId = conv.id;
            })();
            try {
              await conv.creating;
            } finally {
              conv.creating = undefined;
            }
          }
          persistedTurn = await chats.beginTurn({
            conversationId: conv.id,
            agent,
            model,
            effort,
            permission: options.permission,
            cwd: options.cwd,
            remote: Boolean(options.remote),
            prompt,
          });
        } catch {
          markSaveError();
        }
      }

      if (controller.signal.aborted) {
        message.status = 'stopped';
        message.error = null;
      } else {
        const stream = await startTurn(platform, agent, {
          ...options, prompt, model, effort, signal: controller.signal,
        }, store.state.platformMode === 'demo');
        for await (const event of stream) {
          switch (event?.type) {
            case 'session':
              if (event.sessionId) conv.sessions[agent] = String(event.sessionId);
              break;
            case 'text':
              if (typeof event.delta === 'string') message.text += event.delta;
              break;
            case 'step':
              applyStepEvent(message.steps, event);
              break;
            case 'usage':
              message.usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
              break;
            case 'limit':
              message.limit = event;
              onLimit(event);
              break;
            case 'info':
              (message.notes ??= []).push(event.message);
              break;
            case 'error':
              message.error = { code: event.code, message: event.message || genericError().message };
              message.status = 'error';
              break;
            case 'done':
              sawDone = true;
              if (event.status === 'stopped') {
                message.status = 'stopped';
                message.error = null;
              } else if (event.status === 'success' && !message.error) {
                message.status = 'done';
              } else {
                message.status = 'error';
                message.error ??= genericError();
              }
              break;
          }
          const write = persistEvent(event);
          scheduleNotify();
          if (event?.type === 'done') {
            await write;
            break;
          }
        }
        if (!sawDone) {
          message.status = controller.signal.aborted ? 'stopped' : 'error';
          message.error = message.status === 'error' ? message.error ?? genericError() : null;
        }
      }
    } catch (error) {
      message.status = controller.signal.aborted ? 'stopped' : 'error';
      message.error = message.status === 'error' ? {
        code: error?.code, message: error?.message || genericError().message,
      } : null;
    } finally {
      if (!sawDone) {
        await persistEvent({ type: 'done', status: message.status === 'stopped' ? 'stopped' : 'error' });
      }
      if (controllers.get(conv) === controller) {
        controllers.delete(conv);
        conv.running = false;
        message.durationMs = Math.max(0, Date.now() - startedAt);
        conv.updatedAt = Date.now();
        if (conv.archived && conv !== store.getActiveConversation()) {
          store.state.conversations = store.state.conversations.filter(item => item !== conv);
        }
        onRunningChange();
        onTurnSettled(conv, agent);
        store.notify();
      }
    }
  }

  return {
    send,
    stop() { controllers.get(store.getActiveConversation())?.abort(); },
    retry(messageId) {
      const message = store.getActiveConversation().messages.find(message => message.id === messageId);
      if (message?.status === 'error' && message.retryContext) {
        return send(message.retryContext.prompt, message.retryContext);
      }
      return false;
    },
  };
}
