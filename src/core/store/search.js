/** @typedef {{projectId?: string | null, archived?: boolean | null}} ConversationFilter */

export const conversationOrder = 'ORDER BY pinned DESC, updated_at DESC, rowid DESC';

/** @param {ConversationFilter} options */
export function filterConversations({ projectId, archived = false }) {
  const clauses = [];
  /** @type {import('./sqlite.js').SqlParameters} */
  const params = {};
  if (projectId !== undefined) {
    clauses.push(projectId === null ? 'project_id IS NULL' : 'project_id = :projectId');
    if (projectId !== null) params.projectId = projectId;
  }
  if (archived !== null) {
    clauses.push('archived = :archived');
    params.archived = archived;
  }
  return { clauses, params };
}

/** @param {string} query */
export function searchTerms(query) {
  return [...new Set(query.replaceAll('\u0000', ' ').trim().split(/\s+/u).filter(Boolean))];
}

/** @param {string[]} terms @param {import('./sqlite.js').SqlParameters} params */
export function matchConversations(terms, params) {
  const values = terms.map((term, index) => {
    const parameter = `term${index}`;
    // Quote each term as literal FTS text, including MATCH operators.
    params[parameter] = `"${term.replaceAll('"', '""')}"`;
    return `(:${parameter})`;
  });
  params.termCount = terms.length;
  return `id IN (
    WITH terms(term) AS (VALUES ${values.join(', ')}),
    matches(conversation_id, term) AS (
      SELECT c.id, terms.term FROM terms
        JOIN conversations_fts ON conversations_fts MATCH terms.term
        JOIN conversations c ON c.rowid = conversations_fts.rowid
      UNION ALL
      SELECT m.conversation_id, terms.term FROM terms
        JOIN messages_fts ON messages_fts MATCH terms.term
        JOIN messages m ON m.rowid = messages_fts.rowid
    )
    SELECT conversation_id FROM matches
    GROUP BY conversation_id HAVING COUNT(DISTINCT term) = :termCount
  )`;
}
