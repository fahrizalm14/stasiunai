// Memory size limits and token estimate, kept in one place.

export const GLOBAL_MAX = 10;
export const PROJECT_MAX = 30;
export const SESSION_MAX = 50;
/** Global + project above this (estimated) size are sent as a one-line-per-memory index. */
export const FULL_CONTENT_TOKEN_THRESHOLD = 1500;
export const SESSION_TEXT_MAX = 500;

/** Rough estimate (characters / 4); always labelled "perkiraan" in the UI. */
export function estimateTokens(text: string | null | undefined): number {
  return Math.ceil(String(text ?? '').length / 4);
}
