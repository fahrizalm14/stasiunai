// Narrow JSON values before reading provider-specific fields.
export type CliRecord = Record<string, unknown>;

export function record(value: unknown): CliRecord {
  return isRecord(value) ? value : {};
}

export function isRecord(value: unknown): value is CliRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function records(value: unknown): CliRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Some CLI versions serialize counters as strings. */
export function numeric(value: unknown): number {
  return typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
}

export function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
