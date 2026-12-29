export const MAX_REMOTE_FILE_BYTES = 10 * 1024 * 1024;
export const REMOTE_FILE_ID = /^[0-9a-f]{32}$/;

const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 128;
const TTL = 300_000;

export type RemoteFileDirection = 'upload' | 'download';

export function createRemoteFileStore(now = Date.now) {
  const files = new Map<string, { device: string; bytes: Uint8Array<ArrayBuffer>; expires: number }>();

  function sweep(authorized?: ReadonlySet<string>): void {
    const time = now();
    for (const [key, entry] of files) {
      if (entry.expires <= time || (authorized && !authorized.has(entry.device))) files.delete(key);
    }
  }

  return {
    sweep,
    clear: () => files.clear(),
    removeDevices(devices: readonly string[]) {
      for (const [key, entry] of files) if (devices.includes(entry.device)) files.delete(key);
    },
    put(device: string, id: string, direction: RemoteFileDirection, bytes: Uint8Array<ArrayBuffer>): boolean {
      sweep();
      if (!REMOTE_FILE_ID.test(id) || bytes.length > MAX_REMOTE_FILE_BYTES || files.size >= MAX_FILES) return false;
      const key = JSON.stringify([device, id, direction]);
      if (files.has(key)) return false;
      let used = 0;
      for (const entry of files.values()) used += entry.bytes.length;
      if (used + bytes.length > MAX_TOTAL_BYTES) return false;
      files.set(key, { device, bytes, expires: now() + TTL });
      return true;
    },
    take(device: string, id: string, direction: RemoteFileDirection): Uint8Array<ArrayBuffer> | undefined {
      sweep();
      const key = JSON.stringify([device, id, direction]);
      const entry = files.get(key);
      files.delete(key);
      return entry?.bytes;
    },
  };
}

/** Enforce the limit while reading, including chunked requests without Content-Length. */
export async function readRemoteFile(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 120_000);
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > MAX_REMOTE_FILE_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk.value);
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  if (timedOut) throw new RemoteUploadTimeout();
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export class RemoteUploadTimeout extends Error {}
