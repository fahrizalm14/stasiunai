// Turn outcome after the agent finishes: permission block recovery and end-of-turn questions.

import { classifyPermissionBlock, planPermissionKind } from '../core/permission-block.js';
import { canGrantTurnMcp } from '../core/turn-mcp.js';
import { canGrantTurnNetwork, hasTurnConnectionFailure } from '../core/turn-network.js';
import { readQuestion } from '../core/questions.js';
import { MISSING_SESSION_CODE } from '../core/agents/missing-session.js';

const WEB_DENIAL_RE = /^(?:web_?fetch|web_?search|read_url(?:_content)?|search_web|fetch_?url|http_?get)$/i;
const WEB_DENIAL_TITLE_RE = /\b(?:search[ _-]web|web[ _-]search|web[ _-]fetch|read[ _-]url|fetch[ _-]url)\b/i;
const isWebDenial = item => item?.web === true || WEB_DENIAL_RE.test(item?.tool ?? '') || WEB_DENIAL_TITLE_RE.test(item?.tool ?? '');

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
 * @param {{platformKind?: string, accessState?: string, protectWrites?: boolean, networkAccess?: boolean, mcpAccess?: boolean,
 *   withheldMcp?: string[]}} [env]
 */
export function applyTurnOutcome(message, context, env = {}) {
  const app = {
    ...(message.managedArtifacts ? { managedArtifacts: true } : {}),
    ...(Number.isSafeInteger(message.appActionStart) ? { appActionStart: message.appActionStart } : {}),
    ...(message.appActionError ? { appActionError: message.appActionError } : {}),
    ...(message.memoryAction ? { memoryAction: message.memoryAction } : {}),
  };
  // A web tool grant never requires raising the filesystem preset.
  const denials = message.denials ?? [];
  const otherDenials = denials.filter(item => !isWebDenial(item));
  const webDenied = otherDenials.length !== denials.length;
  const requestKind = message.status === 'done' ? planPermissionKind(message.text ?? '') : null;
  const blocked = classifyPermissionBlock({
    agent: context.agent, permission: context.permission ?? 'edit', denials: otherDenials,
    steps: message.steps ?? [], status: message.status ?? 'done', cwd: context.cwd,
    platformKind: env.platformKind, accessState: env.accessState,
    requested: requestKind === 'auto',
  });
  if (blocked) message.blocked = blocked;
  const networkIssue = ['done', 'error'].includes(message.status)
    && (webDenied || requestKind === 'network' || hasTurnConnectionFailure(message))
    ? { canRetry: !env.networkAccess && canGrantTurnNetwork({ ...context, protectWrites: env.protectWrites }) }
    : null;
  if (networkIssue) message.networkIssue = networkIssue;
  // Plan asked for MCP: offer a retry with the enabled servers loaded, like the network grant. Models
  // often offer MCP in prose instead of the block, so a finished Plan turn that withheld enabled servers
  // also offers it (`auto`), ranked below a pending question in the dock.
  const canRetryMcp = !env.mcpAccess && canGrantTurnMcp(context);
  const mcpIssue = requestKind === 'mcp' ? { canRetry: canRetryMcp }
    : message.status === 'done' && canRetryMcp && env.withheldMcp?.length ? { canRetry: true, auto: true } : null;
  if (mcpIssue) message.mcpIssue = mcpIssue;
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
  const retryableFailure = ['error', 'stopped', 'interrupted'].includes(message.status ?? '');
  const needsRetry = blocked || networkIssue || mcpIssue || parsed || sessionMissing || retryableFailure;
  if (!needsRetry && !Object.keys(app).length) return null;
  const retry = needsRetry ? retryFields(context) : null;
  return {
    ...app,
    ...(blocked ? { blocked } : {}),
    ...(denials.length ? { denials } : {}),
    ...(networkIssue ? { networkIssue } : {}),
    ...(mcpIssue ? { mcpIssue } : {}),
    ...(sessionMissing ? { sessionMissing: { message: String(message.error.message ?? '') } } : {}),
    ...(parsed ? {
      question: {
        id: message.question.id, prompt: parsed.prompt, options: parsed.options,
        ...(parsed.multi ? { multi: true } : {}),
        ...(parsed.items?.length > 1 ? { items: parsed.items } : {}),
      },
    } : {}),
    // Recovery and follow-up turns need the original request after the chat is reopened.
    ...(retry ? { retry } : {}),
  };
}

/**
 * Keep only serializable retry fields: no AbortSignal, session link, or attachment contents.
 * @param {any} context
 */
export function retryFields(context = {}) {
  const { prompt, files, agent, model, modelVariants, effort, permission, cwd, remote } = context ?? {};
  if (typeof prompt !== 'string' || typeof agent !== 'string' || !agent) return null;
  const paths = Array.isArray(files)
    ? files.filter(path => typeof path === 'string' && path.trim()).map(path => path.trim())
    : [];
  const variants = modelVariants && typeof modelVariants === 'object' && !Array.isArray(modelVariants)
    ? Object.fromEntries(Object.entries(modelVariants).filter(([, value]) => typeof value === 'string' && value))
    : null;
  return {
    prompt, ...(paths.length ? { files: paths } : {}), agent, ...(model ? { model } : {}),
    ...(variants && Object.keys(variants).length ? { modelVariants: variants } : {}),
    ...(effort ? { effort } : {}), permission: permission ?? 'edit', cwd: cwd || '~',
    ...(remote ? { remote: true } : {}),
  };
}

/**
 * Restore outcome fields on a message read back from SQLite.
 * @param {any} message @param {any} meta
 */
export function restoreTurnOutcome(message, meta) {
  if (!meta || typeof meta !== 'object') return message;
  if (meta.managedArtifacts === true) message.managedArtifacts = true;
  if (Number.isSafeInteger(meta.appActionStart)) message.appActionStart = meta.appActionStart;
  if (typeof meta.appActionError === 'string') message.appActionError = meta.appActionError;
  if (meta.memoryAction?.status) message.memoryAction = meta.memoryAction;
  if (meta.blocked && typeof meta.blocked === 'object') {
    message.blocked = message.status === 'superseded' && meta.blocked.state === 'blocked'
      ? { ...meta.blocked, state: 'resolved' } : meta.blocked;
  }
  if (meta.networkIssue && message.status !== 'superseded') {
    message.networkIssue = { canRetry: meta.networkIssue.canRetry === true };
  }
  if (meta.mcpIssue && message.status !== 'superseded') {
    message.mcpIssue = { canRetry: meta.mcpIssue.canRetry === true, ...(meta.mcpIssue.auto === true ? { auto: true } : {}) };
  }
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
  const retry = retryFields(meta.retry);
  if (retry) message.retryContext = retry;
  return message;
}
