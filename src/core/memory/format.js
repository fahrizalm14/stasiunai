// Memory file format: one fact per Markdown file with a small frontmatter.

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_DESCRIPTION = 140;
export const MAX_BODY = 2000;

/**
 * @typedef {{ name: string, description: string, type: string, body: string }} Memory
 */

/** @param {string} value */
function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Validate and normalize user or model supplied memory input. Throws on bad input.
 * @param {Partial<Memory>} input
 * @returns {Memory}
 */
export function normalizeMemory(input) {
  const name = String(input?.name ?? '').trim().toLowerCase();
  if (!NAME_RE.test(name)) throw new Error('Nama memori harus huruf kecil, angka, atau tanda hubung (maks 64).');
  const type = String(input?.type ?? '').trim();
  if (!MEMORY_TYPES.includes(type)) throw new Error(`Jenis memori tidak dikenal: ${type || '(kosong)'}.`);
  const description = oneLine(input?.description).slice(0, MAX_DESCRIPTION);
  if (!description) throw new Error('Deskripsi memori wajib diisi.');
  const body = String(input?.body ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_BODY);
  return { name, description, type, body };
}

/**
 * Serialize deterministically (no timestamps) so unchanged memories never rewrite a file.
 * @param {Memory} memory
 * @returns {string}
 */
export function serializeMemory(memory) {
  const head = `---\nname: ${memory.name}\ndescription: ${memory.description}\ntype: ${memory.type}\n---\n`;
  return memory.body ? `${head}\n${memory.body}\n` : head;
}

/**
 * Parse a memory file; returns null when it is not a valid memory.
 * @param {string} text
 * @returns {Memory|null}
 */
export function parseMemory(text) {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(String(text).replace(/\r\n/g, '\n'));
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split('\n')) {
    const at = line.indexOf(':');
    if (at > 0) fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  try {
    return normalizeMemory({ ...fields, body: match[2] });
  } catch {
    return null;
  }
}
