const UPLOAD_LINE = /^Lampiran:[ \t]+(\/[^\n\r\0]+\.(?:png|jpe?g|gif|webp))[ \t]*$/gim;

/** Split uploaded image references from a stored user prompt. */
export function splitUploadedImages(text) {
  const paths = [];
  const stripped = String(text ?? '').replace(UPLOAD_LINE, (_line, path) => { paths.push(path); return ''; });
  return { text: stripped.replace(/\n{3,}/g, '\n\n').trim(), paths };
}
