/** Split file paths into batches that stay well below the operating system's argument length limit. */
export const BATCH_MAX_PATHS = 200;
export const BATCH_MAX_BYTES = 32 * 1024;

export function batchPaths(paths: string[]): string[][] {
  const encoder = new TextEncoder();
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const size = encoder.encode(path).length + 1;
    if (batch.length && (batch.length >= BATCH_MAX_PATHS || bytes + size > BATCH_MAX_BYTES)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(path);
    bytes += size;
  }
  if (batch.length) batches.push(batch);
  return batches;
}
