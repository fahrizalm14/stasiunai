// One row per step, so a streaming checkpoint rewrites only the steps that changed.
// The temporary trigger moves one message at a time: the pages freed by its old array are reused by the next one,
// instead of holding both copies of the whole history. Values the reader always ignored are not moved.
export default `
CREATE TABLE message_steps (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK (position >= 0),
  step_json TEXT NOT NULL,
  PRIMARY KEY (message_id, position)
);

CREATE TRIGGER move_message_steps AFTER UPDATE OF steps_json ON messages BEGIN
  INSERT INTO message_steps (message_id, position, step_json)
  SELECT OLD.id, key, value FROM json_each(
    CASE WHEN json_valid(OLD.steps_json)
      THEN CASE json_type(OLD.steps_json) WHEN 'array' THEN OLD.steps_json ELSE '[]' END
      ELSE '[]' END
  ) WHERE type = 'object';
END;
UPDATE messages SET steps_json = NULL WHERE steps_json IS NOT NULL;
DROP TRIGGER move_message_steps;
ALTER TABLE messages DROP COLUMN steps_json;
`;
