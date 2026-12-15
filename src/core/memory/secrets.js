// Shared pattern-based secret filter for storage and agent context.

export const SECRET_RE = /(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\bbearer[ \t]+[A-Za-z0-9._~+/-]{8,}|(?:password|passwd|secret|token|api[_-]?key)["\']?\s*[:=]\s*\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i;

/** @param {unknown} value Text or any JSON-serializable value. */
export function containsSecret(value) {
  return SECRET_RE.test(typeof value === 'string' ? value : JSON.stringify(value ?? ''));
}

// Omit the entire source field before truncation so multiline values cannot leak.
export function safeContextText(value) {
  const text = String(value ?? '');
  return containsSecret(text) ? '[Isi sensitif disembunyikan]' : text;
}

/** Serialize context as a labeled data record, separate from the current request. */
export function contextData(source, value) {
  return JSON.stringify({ sumber: source, isi: safeContextText(value) });
}
