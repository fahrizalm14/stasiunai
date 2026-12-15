// Shared secret filter: memory text matching these patterns is never stored.

export const SECRET_RE = /(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

/** @param {unknown} value Text or any JSON-serializable value. */
export function containsSecret(value) {
  return SECRET_RE.test(typeof value === 'string' ? value : JSON.stringify(value ?? ''));
}
