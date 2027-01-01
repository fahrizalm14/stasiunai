import { parseGitHubLink } from '../github-links.js';
import type { ChatPullRequest, PullRequestState } from '../pull-requests.js';
import type { RecordedStep } from '../types.js';
import type { SqliteClient } from './sqlite.js';

/** Called inside the turn checkpoint transaction, including background turns on the host. */
export const insertCreatedPullRequests = `
  INSERT INTO conversation_pull_requests (conversation_id, host, owner, repo, number, title, url, state, added_at)
  SELECT m.conversation_id, json_extract(pr.value, '$.host'), json_extract(pr.value, '$.owner'),
    json_extract(pr.value, '$.repo'), json_extract(pr.value, '$.number'), '', json_extract(pr.value, '$.url'), 'unknown', :now
  FROM messages m CROSS JOIN json_each(:createdPullRequests) pr WHERE m.id = :assistantMessageId
  ON CONFLICT (conversation_id, host, owner, repo, number) DO NOTHING;
`;

export function createdPullRequests(steps: RecordedStep[]) {
  return steps.flatMap(step => {
    const url = step.info?.createdPullRequest;
    const ref = step.kind === 'command' && step.state === 'done' && typeof url === 'string'
      ? parseGitHubLink(url, 'pull') : null;
    return ref ? [ref] : [];
  });
}

export function createChatPullRequestStore(db: SqliteClient) {
  return {
    listChatPullRequests(conversationId: string): Promise<ChatPullRequest[]> {
      return db.query<ChatPullRequest>(`
        SELECT host, owner, repo, number, title, url, state, synced_at AS syncedAt
        FROM conversation_pull_requests WHERE conversation_id = :conversationId
        ORDER BY added_at DESC, number DESC;`, { conversationId });
    },
    async saveChatPullRequest(conversationId: string, url: string,
      { title = '', state = 'unknown', syncedAt = null, originPath = null }:
      { title?: string; state?: PullRequestState; syncedAt?: number | null; originPath?: string | null } = {},
    ): Promise<void> {
      const ref = parseGitHubLink(url, 'pull');
      if (!ref) throw new Error('Tautan pull request GitHub tidak valid.');
      await db.write(`
        INSERT INTO conversation_pull_requests (conversation_id, host, owner, repo, number, title, url, state, synced_at, added_at, folder_origin_path)
        VALUES (:conversationId, :host, :owner, :repo, :number, :title, :url, :state, :syncedAt, :addedAt, :originPath)
        ON CONFLICT (conversation_id, host, owner, repo, number) DO UPDATE SET
          title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE title END,
          url = CASE WHEN excluded.synced_at IS NOT NULL THEN excluded.url ELSE url END,
          state = CASE WHEN excluded.state <> 'unknown' THEN excluded.state ELSE state END,
          synced_at = coalesce(excluded.synced_at, synced_at)
        WHERE (excluded.synced_at IS NOT NULL AND (synced_at IS NULL OR excluded.synced_at >= synced_at))
          OR (synced_at IS NULL AND excluded.title <> '');
        UPDATE conversation_pull_requests SET folder_origin_path = :originPath
        WHERE :originPath IS NOT NULL AND folder_origin_path IS NULL AND conversation_id = :conversationId
          AND host = :host AND owner = :owner AND repo = :repo AND number = :number;`,
      { conversationId, ...ref, title, state, syncedAt, originPath, addedAt: Date.now() });
    },
  };
}
