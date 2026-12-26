const UPLOAD_LINE = /^Lampiran:[ \t]+(\/[^\n\r\0]+\.(?:png|jpe?g|gif|webp))[ \t]*$/gim;

export interface UploadedImageSplit {
  text: string;
  paths: string[];
}

/** Split uploaded image references from a stored user prompt. */
export function splitUploadedImages(text: string | null | undefined): UploadedImageSplit {
  const paths: string[] = [];
  const stripped = String(text ?? '').replace(UPLOAD_LINE, (_line: string, path: string) => {
    paths.push(path);
    return '';
  });
  return { text: stripped.replace(/\n{3,}/g, '\n\n').trim(), paths };
}
