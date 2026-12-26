// "Kerjakan issue ini": opens a new chat in the issue's repo with a draft prompt. Nothing is sent.

import { issuePrompt, type IssueDetail } from '../core/issues.js';
import { t } from '../core/i18n/index.js';
import type { Conversation, Store } from './state.js';

export interface IssueChatDeps {
  store: Pick<Store, 'getActiveConversation' | 'notify'>;
  createNewChat: (projectId: string | null) => Promise<Conversation | undefined>;
  editText: (text: string, options: { keepDraft: boolean }) => boolean;
  toast: (message: string, options?: { tone?: string }) => void;
}

/** The chat the issue was opened from; only the fields this flow reads. */
export type IssueSource = Pick<Conversation, 'projectId' | 'cwd'> & Partial<Pick<Conversation, 'worktree'>> | null | undefined;

export function createIssueChat({ store, createNewChat, editText, toast }: IssueChatDeps) {
  return async (issue: IssueDetail, source: IssueSource): Promise<boolean> => {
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
