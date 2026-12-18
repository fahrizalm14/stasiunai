// Pure formatting helpers for relative timestamps and working directory labels.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/**
 * Format a timestamp into a compact Indonesian relative time string.
 * Examples: "Baru saja", "9 mnt", "3 j", "2 h", "4 bln", "1 thn".
 * @param {number} timestamp
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function formatRelativeTime(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const diff = Math.max(0, now - timestamp);
  if (diff < MINUTE) return 'Baru saja';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} mnt`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} j`;
  if (diff < MONTH) return `${Math.floor(diff / DAY)} h`;
  if (diff < YEAR) return `${Math.floor(diff / MONTH)} bln`;
  return `${Math.floor(diff / YEAR)} thn`;
}

/**
 * Format an elapsed duration in whole seconds, with minutes for longer turns.
 * Examples: "3 dtk", "1 mnt", "1 mnt 30 dtk".
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  const seconds = Math.max(1, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (!minutes) return `${seconds} dtk`;
  return remainder ? `${minutes} mnt ${remainder} dtk` : `${minutes} mnt`;
}

/**
 * Extract the short display label (last path segment) from a working directory path.
 * Examples: "~/Developer/stasiunai" -> "stasiunai", "~" -> "~", "/" -> "/".
 * @param {string} cwd
 * @returns {string}
 */
export function formatCwdLabel(cwd) {
  const trimmed = (cwd || '').trim();
  if (!trimmed || trimmed === '~' || trimmed === '~/') return '~';
  const cleaned = trimmed.replace(/[\\/]+$/, '');
  if (!cleaned) return '/';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || '~';
}
