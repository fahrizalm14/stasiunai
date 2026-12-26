// In-memory ledger of internal task attempts (handoff, compaction, memory extraction).
// Stores counts and token usage only. Prompts and answers are never kept here.

const MAX_RECORDS = 500;
export const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'thinkingTokens'];

/**
 * One attempt. Unreported usage stays `null`, never 0, so totals can say what is unknown.
 * @typedef {{
 *   kind: string, conversationId: string|null, agent: string, model: string|null, effort: string|null,
 *   status: 'success'|'empty'|'error'|'timeout'|'cancelled', reportedUsage: boolean,
 *   inputTokens: number|null, outputTokens: number|null, cacheReadTokens: number|null,
 *   cacheWriteTokens: number|null, thinkingTokens: number|null, durationMs: number
 * }} AttemptRecord
 */

/**
 * @param {AttemptRecord[]} [initial]
 * @returns {{ add(record: AttemptRecord): void, list(conversationId?: string|null): AttemptRecord[], replace(next: AttemptRecord[]): void }}
 */
export function createUsageLedger(initial = []) {
  /** @type {AttemptRecord[]} */
  const records = Array.isArray(initial) ? initial.slice(-MAX_RECORDS) : [];
  return {
    add(record) {
      records.push(record);
      if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS);
    },
    list(conversationId = undefined) {
      return conversationId === undefined ? [...records] : records.filter(record => record.conversationId === conversationId);
    },
    replace(next) {
      if (!Array.isArray(next)) return;
      records.splice(0, records.length, ...next.slice(-MAX_RECORDS));
    },
  };
}

/**
 * Totals over attempts. Retries count as their own attempts. A failed attempt that already reported
 * usage still adds its tokens. Attempts without usage are counted, not added as zero.
 * @param {AttemptRecord[]} records
 */
export function summarizeUsage(records) {
  const totals = {
    calls: records.length, reportedCalls: 0, unreportedCalls: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0,
    byStatus: {},
  };
  for (const record of records) {
    totals.byStatus[record.status] = (totals.byStatus[record.status] ?? 0) + 1;
    if (record.reportedUsage) totals.reportedCalls += 1;
    else totals.unreportedCalls += 1;
    for (const key of USAGE_KEYS) totals[key] += record[key] ?? 0;
  }
  return totals;
}
