// When a Plan turn stops for a permission that Tanya can ask about, the app continues it in Tanya by itself.

import { readChatAction } from '../core/chat-actions.js';
import { supportsAsk } from './permission-menu.js';
import type { ChatMessage } from './state.js';

/**
 * Whether a finished turn may move to Tanya without a click. Nothing is approved by the move: the agent
 * still has to ask for each action. Every other case keeps the manual permission card.
 */
export function canAutoAsk(message: ChatMessage, platformMode: string | undefined): boolean {
  const { blocked, retryContext } = message;
  if (message.status !== 'done' || blocked?.state !== 'blocked' || !blocked.actions?.includes('change-permission')) return false;
  // Only Plan moves, so a turn that already ran in Tanya can never loop.
  if (!retryContext || !['read-only', 'read'].includes(retryContext.permission ?? '')) return false;
  const agent = retryContext.agent ?? message.agent;
  // Codex edits files inside the work folder without asking in Tanya, so leaving Plan needs the user's click.
  if (!agent || agent === 'codex') return false;
  if (!supportsAsk({ activeAgent: agent, remote: retryContext.remote === true }, platformMode)) return false;
  // These wait for the user's own answer first.
  if (message.question?.status === 'pending' || message.networkIssue?.canRetry) return false;
  if (message.mcpIssue?.canRetry && !message.mcpIssue.auto) return false;
  // A delivered plan is there to be reviewed before it runs.
  return blocked.tool !== 'ExitPlanMode' && readChatAction(message.text ?? '')?.kind !== 'stasiunai-plan-document';
}
