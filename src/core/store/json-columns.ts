// Readers for JSON text columns. Stored JSON is untrusted: it is parsed as `unknown` and checked
// before use, so old or partly written rows still open instead of throwing.

import type { RecordedStep } from '../types.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a JSON text column. Returns undefined for NULL or unreadable text. */
export function parseJsonColumn(text: string | null | undefined): unknown {
  if (text === null || text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Steps column: an array of recorded steps. Entries that are not objects are dropped,
 * and anything other than an array reads as no steps.
 */
export function parseStepsColumn(text: string | null): RecordedStep[] {
  const value = parseJsonColumn(text);
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord) as unknown as RecordedStep[];
}

/** Metadata column: only object values are kept. */
export function parseMetaColumn(text: string | null): Record<string, unknown> | undefined {
  const value = parseJsonColumn(text);
  return isRecord(value) ? value : undefined;
}

/** A stored field that should be a string. Other types read as missing. */
export function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A stored field that should be a finite number. Other types read as missing. */
export function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
