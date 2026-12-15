// Deterministic memory prefix for the first message of a new agent session.
// Order runs from most stable to most volatile (Global, Project, Session) so provider
// prompt caches keep the longest identical byte prefix. No timestamps, fixed ordering
// (name, then id), fixed whitespace: unchanged memories always yield identical bytes.

import { buildIndex, GLOBAL_HEADER } from './index.js';
import { estimateTokens, FULL_CONTENT_TOKEN_THRESHOLD } from './limits.js';

// Stable on purpose: identical bytes on every session keep provider prompt caches valid.
export const APP_INSTRUCTION_VERSION = 1;
export const APP_NOTE = 'StasiunAI menampilkan hasil di panel Artefak dan di chat. Simpan file hasil yang dipakai proyek '
  + '(gambar, HTML, Markdown, SVG, PDF) di folder proyek dan sebutkan setiap path absolut pada baris tersendiri dengan format `Artefak: /path/file.ext`. '
  + 'Salin gambar hasil generate yang dipakai proyek ke folder proyek. '
  + 'Jika folder keluaran percakapan diberikan, gunakan folder itu untuk hasil percakapan tanpa proyek. '
  + 'Untuk tugas bertahap, tampilkan rencana sebelum bekerja dan perbarui statusnya. Gunakan alat todo bawaan. '
  + 'Jika alat tidak tersedia, gagal, atau tidak kamu gunakan, selalu kirim checklist lengkap pada giliran itu; tanpa checklist tab Rencana kosong. '
  + 'Gunakan blok Markdown yang dibuka dengan tiga backtick diikuti stasiunai-plan, lalu satu item per baris '
  + '(`- [ ] Belum`, `- [~] Berjalan`, `- [x] Selesai`), dan tutup dengan tiga backtick pada baris sendiri.';
export const GLOBAL_TITLE = 'Memori global:';
export const PROJECT_TITLE = 'Memori proyek:';
export const SESSION_TITLE = 'Catatan memori sesi ini:';
export const UPDATE_TITLE = '[Pembaruan memori dari pengguna. Berlaku mulai sekarang; jangan dibalas.]';

/** @typedef {import('./format.js').Memory & { id?: string }} PrefixMemory */
/** @typedef {import('../store/session-memories.js').SessionMemoryRow} SessionRow */

/** @param {string} text */
const clean = text => String(text ?? '').replace(/\r\n?/g, '\n').trim();

/** Stable order: name, then id. Never depends on input order. @param {PrefixMemory[]} memories */
export function sortMemories(memories) {
  const key = value => String(value ?? '');
  return [...memories].sort((a, b) =>
    (key(a.name) < key(b.name) ? -1 : key(a.name) > key(b.name) ? 1 : 0)
    || (key(a.id) < key(b.id) ? -1 : key(a.id) > key(b.id) ? 1 : 0));
}

/** One memory as full content: name, description, and its body when it adds anything. @param {PrefixMemory} memory */
function fullLine(memory) {
  const description = clean(memory.description).replace(/\s+/g, ' ');
  const body = clean(memory.body);
  const head = `- ${memory.name}: ${description}`;
  if (!body || body.replace(/\s+/g, ' ') === description) return head;
  return `${head}\n${body.split('\n').map(line => `  ${line}`.trimEnd()).join('\n')}`;
}

/**
 * Serialize one scope as full content. Pending memories are never included.
 * @param {PrefixMemory[]} memories
 * @param {string} title
 */
export function serializeScope(memories, title) {
  const lines = sortMemories(memories.filter(m => m.status !== 'pending')).map(fullLine);
  return lines.length ? `${title}\n${lines.join('\n')}\n` : '';
}

/**
 * Build the stable part (app note, Global, Project). Full content when small, else an index.
 * @param {{ global: PrefixMemory[], project?: PrefixMemory[], projectId?: string|null, threshold?: number }} input
 * @returns {{ text: string, mode: 'full'|'index' }}
 */
export function buildStablePrefix({ global, project = [], projectId = null, threshold = FULL_CONTENT_TOKEN_THRESHOLD, includeAppNote = true }) {
  const fullGlobal = serializeScope(global, GLOBAL_TITLE);
  const fullProject = serializeScope(project, PROJECT_TITLE);
  if (estimateTokens(fullGlobal + fullProject) <= threshold) {
    return { text: [includeAppNote ? APP_NOTE : '', fullGlobal, fullProject].filter(Boolean).map(clean).join('\n\n'), mode: 'full' };
  }
  const active = list => list.filter(m => m.status !== 'pending');
  const projectHeader = `Memori proyek (baca file di ~/.stasiunai/memory/projects/${projectId}/<nama>.md bila relevan):`;
  const parts = [includeAppNote ? APP_NOTE : '', buildIndex(active(global), undefined, GLOBAL_HEADER), buildIndex(active(project), undefined, projectHeader)];
  return { text: parts.filter(Boolean).map(clean).join('\n\n'), mode: 'index' };
}

/** @param {string} text */
const quote = text => `"${clean(text).replace(/\s+/g, ' ')}"`;

/**
 * Replay the append-only log into current items (for the UI): facts with corrections applied.
 * @param {SessionRow[]} rows Oldest first.
 * @returns {(SessionRow & { removed?: boolean })[]}
 */
export function replaySession(rows) {
  /** @type {Map<string, SessionRow & { removed?: boolean }>} */
  const items = new Map();
  for (const row of rows) {
    if (row.kind === 'fact') items.set(row.id, { ...row });
    else if (row.kind === 'correction' && items.has(row.targetId)) {
      const item = items.get(row.targetId);
      if (clean(row.text)) Object.assign(item, { text: row.text, removed: false });
      else item.removed = true;
    }
  }
  return [...items.values()].filter(item => !item.removed);
}

/**
 * Render active session rows as lines, strictly in append order: a new fact or correction only
 * ever adds lines at the end. Corrections never rewrite earlier lines.
 * @param {SessionRow[]} rows Oldest first.
 */
export function sessionLines(rows) {
  const texts = new Map();
  const lines = [];
  for (const row of rows) {
    if (row.status !== 'active') continue;
    if (row.kind === 'fact') {
      texts.set(row.id, row.text);
      lines.push(`- ${clean(row.text).replace(/\s+/g, ' ')}`);
    } else if (row.kind === 'correction' && texts.has(row.targetId)) {
      const before = texts.get(row.targetId);
      if (before === null) {
        // Undo of a removal: the fact comes back as a new line.
        if (clean(row.text)) lines.push(`- ${clean(row.text).replace(/\s+/g, ' ')}`);
        if (clean(row.text)) texts.set(row.targetId, row.text);
        continue;
      }
      if (clean(row.text)) {
        lines.push(`- Koreksi: ${quote(before)} menjadi ${quote(row.text)}`);
        texts.set(row.targetId, row.text);
      } else {
        lines.push(`- Abaikan: ${quote(before)}`);
        texts.set(row.targetId, null);
      }
    }
  }
  return lines;
}

/** @param {SessionRow[]} rows */
export function serializeSession(rows) {
  const lines = sessionLines(rows);
  return lines.length ? `${SESSION_TITLE}\n${lines.join('\n')}\n` : '';
}

/**
 * Full memory context for a new session: stable prefix, then session notes.
 * @param {string} stable
 * @param {SessionRow[]} rows
 */
export function composeContext(stable, rows) {
  return [stable, serializeSession(rows)].filter(Boolean).map(clean).join('\n\n');
}
