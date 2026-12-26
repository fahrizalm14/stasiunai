// Recognize "the CLI no longer has this session" so the chat can offer a fresh session
// from a summary instead of retrying the same stale id. Messages were captured from the real CLIs:
//   claude: "No conversation found with session ID: <id>" (stream-json result, resume_target_not_found)
//   codex:  "thread/resume failed: no rollout found for thread id <id> (code -32600)" (stderr)
//   agy:    "conversation \"<id>\" not found" (stream-json) / "Session not found: <id>" (ACP)

export const MISSING_SESSION_CODE = 'ESESSIONMISSING';

const PATTERNS: Readonly<Record<string, RegExp>> = {
  claude: /No conversation found with session ID/i,
  codex: /no rollout found for thread id/i,
  agy: /conversation "[^"]+" not found|Session not found:/i,
};

export function isMissingSessionError(agent: string, message: unknown) {
  const pattern = Object.hasOwn(PATTERNS, agent) ? PATTERNS[agent] : undefined;
  return Boolean(pattern && typeof message === 'string' && pattern.test(message));
}
