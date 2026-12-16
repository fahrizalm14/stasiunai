// Turn outcome after the agent finishes: permission block recovery and end-of-turn questions.

import { classifyPermissionBlock } from '../core/permission-block.js';
import { readQuestion } from '../core/questions.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';

/**
 * @typedef {{ prompt: string, options: string[], status: 'pending'|'answered'|'dismissed',
 *   id?: string, answer?: string | null }} MessageQuestion
 */

/**
 * Decide blocked/question state for a finished assistant message. Mutates the message and returns
 * the metadata to persist with it, or null when there is nothing to record.
 * @param {import('./state.js').ChatMessage & {denials?: any[], blocked?: any, question?: MessageQuestion}} message
 * @param {{agent: string, prompt?: string, files?: string[], model?: string, effort?: string,
 *   permission?: string, cwd?: string, remote?: boolean}} context
 * @param {{platformKind?: string, accessState?: string}} [env]
 */
export function applyTurnOutcome(message, context, env = {}) {
  const blocked = classifyPermissionBlock({
    agent: context.agent, permission: context.permission ?? 'edit', denials: message.denials ?? [],
    steps: message.steps ?? [], status: message.status ?? 'done', cwd: context.cwd,
    platformKind: env.platformKind, accessState: env.accessState,
  });
  if (blocked) message.blocked = blocked;
  // A question counts only when the turn ended normally; a failed turn keeps its block as text.
  const parsed = message.status === 'done' ? readQuestion(message.text ?? '') : null;
  if (parsed) {
    message.question = {
      id: crypto.randomUUID(), prompt: parsed.prompt, options: parsed.options,
      ...(parsed.multi ? { multi: true } : {}),
      ...(parsed.items?.length > 1 ? { items: parsed.items } : {}),
      status: 'pending',
    };
  }
  // A stale session id must survive a reload, or the recovery action would disappear with it.
  const sessionMissing = message.error?.code === MISSING_SESSION_CODE;
  if (!blocked && !parsed && !sessionMissing) return null;
  return {
    ...(blocked ? { blocked, denials: message.denials } : {}),
    ...(sessionMissing ? { sessionMissing: { message: String(message.error.message ?? '') } } : {}),
    ...(parsed ? {
      question: {
        id: message.question.id, prompt: parsed.prompt, options: parsed.options,
        ...(parsed.multi ? { multi: true } : {}),
        ...(parsed.items?.length > 1 ? { items: parsed.items } : {}),
      },
    } : {}),
    // Recovery and follow-up turns need the original request after the chat is reopened.
    retry: retryFields(context),
  };
}

/** @param {any} context */
function retryFields({ prompt, files, agent, model, modelVariants, effort, permission, cwd, remote }) {
  return {
    prompt, ...(files?.length ? { files } : {}), agent, ...(model ? { model } : {}),
    ...(modelVariants ? { modelVariants } : {}), ...(effort ? { effort } : {}),
    permission: permission ?? 'edit', cwd: cwd || '~', ...(remote ? { remote: true } : {}),
  };
}

/**
 * Restore outcome fields on a message read back from SQLite.
 * @param {any} message @param {any} meta
 */
export function restoreTurnOutcome(message, meta) {
  if (!meta || typeof meta !== 'object') return message;
  if (meta.blocked && typeof meta.blocked === 'object') message.blocked = meta.blocked;
  if (meta.sessionMissing && typeof meta.sessionMissing === 'object') {
    message.error = { code: MISSING_SESSION_CODE, message: String(meta.sessionMissing.message ?? '') };
  }
  if (Array.isArray(meta.denials)) message.denials = meta.denials;
  if (meta.question?.prompt) {
    const items = Array.isArray(meta.question.items) && meta.question.items.length > 1
      ? meta.question.items.map(item => ({
        prompt: String(item.prompt ?? ''),
        options: (item.options ?? []).map(String),
        ...(item.multi ? { multi: true } : {}),
      }))
      : null;
    message.question = {
      ...(meta.question.id ? { id: String(meta.question.id) } : {}),
      prompt: String(meta.question.prompt), options: (meta.question.options ?? []).map(String),
      ...(meta.question.multi ? { multi: true } : {}),
      ...(items ? { items } : {}),
      status: 'pending',
    };
  }
  if (meta.retry?.prompt && meta.retry.agent) message.retryContext = { ...meta.retry };
  return message;
}
