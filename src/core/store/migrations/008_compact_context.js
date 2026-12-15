// Remove private compaction records orphaned by older conversation deletions.
export default `
  DELETE FROM settings
  WHERE key GLOB 'compactContext:*'
    AND NOT EXISTS (
      SELECT 1 FROM conversations
      WHERE id = substr(substr(settings.key, 16), 1, instr(substr(settings.key, 16), ':') - 1)
    );
  UPDATE agent_sessions SET ended_at = (unixepoch() * 1000)
  WHERE ended_at IS NULL AND EXISTS (
    SELECT 1 FROM settings
    WHERE key = 'compactContext:' || agent_sessions.conversation_id || ':' || agent_sessions.agent
      AND json_extract(value_json, '$.pending') = 1
  );
`;
