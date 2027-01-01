// SQL for the steps of a message, stored as one row per step and keyed by position.

/** The steps as one JSON array in order, or NULL without steps. Use where `messages` is in scope. */
export const stepsJsonColumn = `(
  SELECT '[' || group_concat(step_json, ',') || ']' FROM (
    SELECT step_json FROM message_steps WHERE message_id = messages.id ORDER BY position
  )
)`;

/** Bytes the steps take in the shell's -json output. */
export const stepsOutputBytes = `coalesce((
  SELECT sum(1 + length(CAST(json_quote(step_json) AS BLOB))) FROM message_steps WHERE message_id = messages.id
), 0)`;

/**
 * Write the steps in the JSON array or position-keyed object bound as `source`. Steps that did not change are not
 * written again, and a message deleted in the meantime is skipped. Both names are parameter names from our own code.
 */
export function upsertSteps(messageId: string, source: string): string {
  return `
    INSERT INTO message_steps (message_id, position, step_json)
    SELECT :${messageId}, CAST(key AS INTEGER), value FROM json_each(:${source})
    WHERE type = 'object' AND EXISTS (SELECT 1 FROM messages WHERE id = :${messageId})
    ON CONFLICT (message_id, position) DO UPDATE SET step_json = excluded.step_json
      WHERE step_json IS NOT excluded.step_json;`;
}

/** Make the JSON array bound as `source` the complete list of steps; NULL removes all of them. */
export function replaceSteps(messageId: string, source: string): string {
  return `
    DELETE FROM message_steps WHERE message_id = :${messageId}
      AND position NOT IN (SELECT key FROM json_each(:${source}) WHERE type = 'object');${upsertSteps(messageId, source)}`;
}
