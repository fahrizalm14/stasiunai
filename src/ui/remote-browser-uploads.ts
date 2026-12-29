import { randomToken } from '../core/remote/crypto.js';
import { REMOTE_FILE_ID } from '../core/remote/files.js';
import type { RemoteUpload } from './remote-attachments.js';

export function createRemoteBrowserUploads() {
  let uploaded = new WeakMap<File, { id: string; expires: number }>();
  const requests = new Map<string, { text: string; files: File[]; id: string }>();
  return {
    clear() {
      uploaded = new WeakMap();
      requests.clear();
    },
    async prepare(
      conversationId: string, text: string, files: File[], upload: (file: File) => Promise<string | null>,
      onProgress: (message: string) => void,
    ) {
      const cache = uploaded;
      const ids: RemoteUpload[] = [];
      for (const [index, file] of files.entries()) {
        onProgress(`Mengunggah lampiran ${index + 1} dari ${files.length}…`);
        const existing = cache.get(file);
        const started = Date.now();
        const id = existing && existing.expires > started ? existing.id : await upload(file);
        if (cache !== uploaded || !id || !REMOTE_FILE_ID.test(id)) return null;
        if (id !== existing?.id) cache.set(file, { id, expires: started + 4 * 60_000 });
        ids.push({ id, name: file.name });
      }
      const previous = requests.get(conversationId);
      const request = previous?.text === text && previous.files.length === files.length
        && previous.files.every((item, index) => item === files[index])
        ? previous : { text, files, id: randomToken(16) };
      requests.set(conversationId, request);
      // The Mac consumes the uploads when it handles the command. A retry then needs fresh IDs.
      for (const file of files) cache.delete(file);
      onProgress('Menunggu konfirmasi dari Mac…');
      return { attachmentIds: ids, attachmentRequest: request.id };
    },
    complete(conversationId: string) { requests.delete(conversationId); },
  };
}
