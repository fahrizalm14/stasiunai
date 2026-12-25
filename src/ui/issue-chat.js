// "Kerjakan issue ini": opens a new chat in the issue's repo with a draft prompt. Nothing is sent.

import { issuePrompt } from '../core/issues.js';
import { t } from '../core/i18n/index.js';

/**
 * @param {{
 *   store: { getActiveConversation(): any, notify(): void },
 *   createNewChat: (projectId: string | null) => Promise<any>,
 *   editText: (text: string, options: { keepDraft: boolean }) => boolean,
 *   toast: (message: string, options?: { tone?: string }) => void,
 * }} deps
 * @returns {(issue: import('../core/issues.js').IssueDetail, source: any) => Promise<boolean>}
 */
export function createIssueChat({ store, createNewChat, editText, toast }) {
  return async (issue, source) => {
    // A worktree belongs to its own chat; the new chat starts from the repo it was made from.
    const folder = source?.worktree?.repo || source?.cwd || '~';
    const conv = await createNewChat(source?.projectId ?? null);
    if (!conv || store.getActiveConversation() !== conv) {
      toast(t('panel.issues.chat_failed'), { tone: 'error' });
      return false;
    }
    if (conv.cwd !== folder) {
      conv.cwd = folder;
      store.notify();
    }
    // An unsent draft may be reused here, so text the user already typed stays.
    const filled = editText(issuePrompt(issue), { keepDraft: true });
    if (!filled) toast(t('panel.issues.chat_failed'), { tone: 'error' });
    return filled;
  };
}
