import { createConversation, isEmptyDraft, nextId } from './state.js';
import { sanitizeStepInfo } from '../core/step-info.js';

/** @typedef {import('./state.js').AgentId} AgentId */
/** @typedef {import('./state.js').EffortLevel} EffortLevel */
/** @typedef {import('./state.js').ChatMessage} ChatMessage */
/** @typedef {import('./state.js').Conversation} Conversation */

/**
 * Convert a stored SQLite message row into a UI ChatMessage.
 * @param {any} row
 * @returns {ChatMessage}
 */
export function mapStoredMessage(row) {
  const role = row.role === 'user' ? 'user' : 'assistant';
  if (role === 'user') {
    return {
      id: String(row.id || nextId('usr')),
      role: 'user',
      createdAt: Number(row.createdAt ?? Date.now()),
      text: typeof row.text === 'string' ? row.text : '',
    };
  }

  const status = row.status === 'streaming' ? 'stopped' : row.status ?? 'done';
  const rawSteps = Array.isArray(row.steps) ? row.steps : [];
  const steps = rawSteps.map((step) => {
    const info = sanitizeStepInfo(step?.info);
    return {
      id: String(step?.id || nextId('step')),
      kind: step?.kind || 'tool',
      title: String(step?.title || 'Langkah'),
      detail: String(step?.detail || ''),
      state: String(step?.state === 'running' && ['stopped', 'error'].includes(status) ? 'error' : step?.state || 'done'),
      textOffset: Number.isSafeInteger(step?.textOffset) ? step.textOffset : undefined,
      ...(step?.output === true ? { output: true } : {}),
      ...(info ? { info } : {}),
    };
  });

  const usage = row.usage && typeof row.usage === 'object'
    ? {
      inputTokens: Number(row.usage.inputTokens ?? 0),
      outputTokens: Number(row.usage.outputTokens ?? 0),
    }
    : null;

  return {
    id: String(row.id || nextId('ast')),
    role: 'assistant',
    createdAt: Number(row.createdAt ?? Date.now()),
    text: typeof row.text === 'string' ? row.text : '',
    ...(Number.isSafeInteger(row.answerOffset) ? { answerOffset: row.answerOffset } : {}),
    agent: /** @type {AgentId} */ (row.agent || 'claude'),
    model: row.model || '',
    effort: /** @type {EffortLevel | undefined} */ (row.effort || undefined),
    steps,
    usage,
    status,
    error: status === 'error' ? { message: 'Permintaan sebelumnya gagal.' } : null,
  };
}

/**
 * Map a stored conversation metadata row into a UI Conversation, preserving live in-memory fields.
 * @param {any} row
 * @param {Conversation | undefined} [existing]
 * @returns {Conversation}
 */
export function mapStoredConversation(row, existing) {
  if (existing) {
    existing.projectId = row.projectId ?? null;
    existing.title = row.title || existing.title;
    existing.pinned = Boolean(row.pinned);
    existing.archived = Boolean(row.archived);
    existing.createdAt = Number(row.createdAt ?? existing.createdAt);
    existing.updatedAt = Math.max(existing.updatedAt, Number(row.updatedAt ?? 0));
    existing.persisted = true;
    return existing;
  }

  return createConversation({
    id: String(row.id),
    projectId: row.projectId ?? null,
    title: row.title || 'Percakapan baru',
    pinned: Boolean(row.pinned),
    archived: Boolean(row.archived),
    persisted: true,
    loaded: false,
    createdAt: Number(row.createdAt ?? Date.now()),
    updatedAt: Number(row.updatedAt ?? Date.now()),
  });
}

/** @param {ReturnType<import('./state.js').createStore>['state']} state */
export function getVisibleConversations(state) {
  const byId = new Map(state.conversations.map(conv => [conv.id, conv]));
  const stored = state.visibleConversationIds;
  const storedIds = new Set(stored);

  // Use SQLite's order for ties and include live/local conversations not yet in the snapshot.
  const candidates = stored === null
    ? state.conversations
    : [
      ...stored.map(id => byId.get(id)).filter(Boolean),
      ...state.conversations.filter(conv =>
        (!conv.persisted || conv.running || conv.localHistory || conv.loaded) &&
        !storedIds.has(conv.id)),
    ];

  return candidates
    .filter(conv => !conv.archived && !isEmptyDraft(conv))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
}
