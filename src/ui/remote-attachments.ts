import { REMOTE_FILE_ID } from '../core/remote/files.js';
import { imageMimeFor, isSupportedTextFile, MAX_ATTACHMENT_BYTES, MAX_IMAGE_UPLOAD_BYTES, readAttachment, type PendingAttachment } from './attachments.js';

export const MAX_REMOTE_ATTACHMENTS = 5;
export const REMOTE_ATTACHMENT_ERROR = 'Lampiran tidak valid atau sudah kedaluwarsa. Coba unggah lagi.';

export interface RemoteUpload {
  id: string;
  name: string;
}

export function remoteAttachmentError(name: string, size?: number): string | null {
  if (!name.trim() || name.length > 255 || name === '.' || name === '..' || /[/\\\u0000-\u001f\u007f]/u.test(name)) {
    return 'Nama file lampiran tidak valid.';
  }
  const image = imageMimeFor(name);
  if (!image && !isSupportedTextFile({ name })) return 'Pilih gambar PNG, JPG, GIF, WebP, atau file teks.';
  if (size !== undefined && size > (image ? MAX_IMAGE_UPLOAD_BYTES : MAX_ATTACHMENT_BYTES)) {
    return image ? 'Ukuran gambar maksimal 10 MB.' : 'Ukuran file teks maksimal 512 KB.';
  }
  return null;
}

export async function readRemoteAttachments(
  input: unknown,
  take: (id: string) => Promise<ArrayBuffer | null>,
): Promise<PendingAttachment[] | null> {
  if (!Array.isArray(input) || !input.length || input.length > MAX_REMOTE_ATTACHMENTS) return null;
  const ids = new Set<string>();
  const files: RemoteUpload[] = [];
  for (const item of input) {
    if (typeof item?.id !== 'string' || !REMOTE_FILE_ID.test(item.id) || ids.has(item.id)
      || typeof item.name !== 'string' || remoteAttachmentError(item.name)) return null;
    ids.add(item.id);
    files.push({ id: item.id, name: item.name });
  }
  const attachments: PendingAttachment[] = [];
  try {
    for (const { id, name } of files) {
      const body = await take(id);
      if (!body || remoteAttachmentError(name, body.byteLength)) return null;
      const image = imageMimeFor(name);
      const content = image ? '' : new TextDecoder('utf-8', { fatal: true }).decode(body);
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(content)) return null;
      const result = await readAttachment({ name, size: body.byteLength, arrayBuffer: async () => body, text: async () => content });
      if (!result.ok) return null;
      attachments.push(result.attachment);
    }
  } catch {
    return null;
  }
  return attachments;
}
