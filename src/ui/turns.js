import { finalizeAgentSteps, recordAgentStep } from '../core/agent-steps.js';
import { trackGeneratedImages } from '../core/generated-images.js';
import { startAgentTurn } from './agents.js';
import { nextId, canSend, canSendTurn, selectedModel } from './state.js';

const MAX_AUTO_TITLE_LENGTH = 240;

/**
 * Derive a single-line title from the first user message.
 * Kept long enough for CSS ellipsis across wide sidebars while capping pathological prompts.
 * @param {string} text
 * @returns {string}
 */
function titleFromPrompt(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return 'Percakapan baru';
  return Array.from(clean).slice(0, MAX_AUTO_TITLE_LENGTH).join('');
}

const genericError = () => ({ message: 'Agen gagal menyelesaikan permintaan.' });

export function createChatTurns({
  store, getPlatform, getChats = () => null, onRunningChange = () => {},
  onTurnSettled = () => {}, onLimit = () => {}, prepareContext = null, scheduleFrame = requestAnimationFrame,
  startTurn = startAgentTurn, ensureModelsLoaded = async () => {}, alignModel = () => {},
}) {
  /** @type {Map<import('./state.js').Conversation, AbortController>} */
  const controllers = new Map();

  function send(prompt, retryContext, titleText = prompt, conv = store.getActiveConversation()) {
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
    void run(conv, platform, context, controller, Boolean(retryContext), titleText);
    return true;
  }

  async function continueWith(agent, messageId) {
    const conv = store.getActiveConversation();
    const prompt = conv.messages.find(message => message.id === messageId)?.retryContext?.prompt;
    if (!prompt || conv.running) return false;
    const lastMessage = conv.messages.at(-1);
    const originalAgent = conv.activeAgent;
    const { cwd, projectId } = conv;
    await ensureModelsLoaded(agent);
    if (conv !== store.getActiveConversation() || conv.running || conv.archived
      || conv.messages.at(-1) !== lastMessage || conv.activeAgent !== originalAgent
      || conv.cwd !== cwd || conv.projectId !== projectId) return false;
    conv.activeAgent = agent;
    conv.activeModel = '';
    conv.configuredModel = false;
    alignModel(conv);
    if (send(prompt, undefined, prompt, conv)) return true;
    store.notify();
    return false;
  }

  async function run(conv, platform, context, controller, isRetry, titleText) {
    const { agent, prompt, model, effort, ...options } = context;
    const fromAgent = conv.lastMessageAgent;
    /** @type {import('./state.js').ChatMessage | null} */
    let divider = null;
    if (conv.lastMessageAgent && conv.lastMessageAgent !== agent) {
      divider = {
        id: nextId('div'), role: 'divider', createdAt: Date.now(),
        fromAgent: conv.lastMessageAgent, toAgent: agent, toModel: model,
      };
      conv.messages.push(divider);
    }
    const chats = getChats();
    // The store records a user row for each attempt. Keep the visible history in sync.
    if (!isRetry || chats) {
      if (!conv.messages.length && !conv.customTitle) conv.title = titleFromPrompt(titleText);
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
    let stepsChanged = false;
    function scheduleNotify() {
      if (framePending) return;
      framePending = true;
      scheduleFrame(() => {
        framePending = false;
        const update = { conversation: conv, message, stepsChanged };
        stepsChanged = false;
        store.notify(update);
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
    // What the agent actually receives; the visible/persisted prompt stays what the user typed.
    let agentPrompt = prompt;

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
              store.notify();
            })();
            try {
              await conv.creating;
            } finally {
              conv.creating = undefined;
            }
          }
          if (prepareContext) {
            try {
              const prepared = await prepareContext({
                conversationId: conv.id, toAgent: agent, toModel: model, fromAgent,
                prompt, projectId: conv.projectId ?? null, cwd: options.cwd,
              });
              agentPrompt = prepared?.prompt || prompt;
              if (divider && prepared?.handoff) {
                divider.summary = prepared.handoff.summary;
                scheduleNotify();
              }
            } catch { agentPrompt = prompt; }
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
        const generatedImages = platform.fs?.home && (agent === 'codex' || agent === 'agy')
          ? await trackGeneratedImages(platform, { agent, conversationId: conv.id, sessionId: options.sessionId })
          : null;
        const attachGeneratedImages = async () => {
          if (!generatedImages) return;
          for await (const path of generatedImages(conv.sessions[agent])) {
            const stepEvent = { type: 'step', kind: 'file', title: 'Gambar dihasilkan', detail: path, state: 'done' };
            recordAgentStep(message.steps, stepEvent, message.text.length, () => nextId('step'));
            stepsChanged = true;
            await persistEvent(stepEvent);
          }
        };
        const stream = await startTurn(platform, agent, {
          ...options, prompt: agentPrompt, model, effort, signal: controller.signal,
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
              recordAgentStep(message.steps, event, message.text.length, () => nextId('step'));
              stepsChanged = true;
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
          if (event?.type === 'done') await attachGeneratedImages();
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
        finalizeAgentSteps(message.steps, message.status);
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
    send: (prompt, titleText) => send(prompt, undefined, titleText),
    continueWith,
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
