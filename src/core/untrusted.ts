// Readers for data whose shape is not guaranteed: CLI output, stored JSON and tool input.
// They narrow `unknown` values without casts, so callers handle missing or wrong types explicitly.

export type Loose = Record<string, unknown>;

/** A non-null object that is not an array. */
export function isRecord(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** Read one field of an object-like value. Anything else reads as undefined. */
export function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

/** A string value, or '' for anything else. */
export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A list value, or [] for anything else. */
export function asList(value: unknown): unknown[] {
  return isList(value) ? value : [];
}

/** A non-negative safe integer, or undefined. */
export function countValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
