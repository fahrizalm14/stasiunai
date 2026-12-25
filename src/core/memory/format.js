// Memory file format: one fact per Markdown file with a small frontmatter.

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_DESCRIPTION = 140;
export const MAX_BODY = 2000;

/**
 * @typedef {{ name: string, description: string, type: string, body: string,
 *   status?: 'pending', origin?: 'auto'|'manual', source?: string, created?: number, approved?: true }} Memory
 * Optional fields are UI metadata only; they are never part of what is sent to an agent.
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
  /** @type {Memory} */
  const memory = { name, description, type, body };
  if (input?.status === 'pending' || (input?.origin === 'auto' && input.approved !== true)) memory.status = 'pending';
  if (input?.approved === true) memory.approved = true;
  if (input?.origin === 'auto' || input?.origin === 'manual') memory.origin = input.origin;
  const source = oneLine(input?.source).slice(0, 80);
  if (source) memory.source = source;
  const created = Number(input?.created);
  if (Number.isFinite(created) && created > 0) memory.created = Math.floor(created);
  return memory;
}

/**
 * Serialize deterministically (no timestamps) so unchanged memories never rewrite a file.
 * @param {Memory} memory
 * @returns {string}
 */
export function serializeMemory(memory) {
  const extra = [
    memory.status === 'pending' ? 'status: pending' : '',
    memory.approved ? 'approved: true' : '',
    memory.origin ? `origin: ${memory.origin}` : '',
    memory.source ? `source: ${memory.source}` : '',
    memory.created ? `created: ${memory.created}` : '',
  ].filter(Boolean).map(line => `${line}\n`).join('');
  const head = `---\nname: ${memory.name}\ndescription: ${memory.description}\ntype: ${memory.type}\n${extra}---\n`;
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
    return normalizeMemory({ ...fields, approved: /** @type {true} */ (fields.approved === 'true'), body: match[2] });
  } catch {
    return null;
  }
}
