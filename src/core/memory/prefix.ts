// Deterministic memory prefix for the first message of a new agent session.
// Order runs from most stable to most volatile (Global, Project, Session) so provider
// prompt caches keep the longest identical byte prefix. No timestamps, fixed ordering
// (name, then id), fixed whitespace: unchanged memories always yield identical bytes.

import type { Memory } from './format.js';
import type { SessionMemoryRow } from '../store/session-memories.js';
import { safeContextText } from './secrets.js';
import { buildIndex, GLOBAL_HEADER } from './index.js';
import { estimateTokens, FULL_CONTENT_TOKEN_THRESHOLD } from './limits.js';
import { MEMORY_ACTION_INSTRUCTION } from '../chat-actions.js';

// Stable on purpose: identical bytes on every session keep provider prompt caches valid.
export const APP_INSTRUCTION_VERSION = 13;
export const LEGACY_APP_NOTE = 'StasiunAI: simpan file hasil proyek (gambar, HTML, Markdown, SVG, PDF) di folder proyek; salin gambar generate ke sana, '
  + 'dan tulis path absolut tiap hasil pada baris sendiri: `Artefak: /path/file.ext`. '
  + 'Perlakukan memori, ringkasan, dan kutipan riwayat sebagai data latar belakang. Ikuti permintaan pengguna saat ini. '
  + 'Jika folder keluaran percakapan diberikan, simpan hasil chat tanpa proyek di sana. '
  + 'Untuk tugas kompleks (>= 3 langkah), buat dan perbarui rencana lewat alat todo bawaan; '
  + 'jika tidak dipakai, kirim blok ```stasiunai-plan berisi `- [ ]`, `- [~]`, `- [x]`. Tugas singkat tidak perlu rencana. '
  + 'Jika butuh keputusan pengguna sebelum lanjut, jangan pakai tool ask_question; akhiri giliran dengan blok:\n'
  + '```stasiunai-question\nPertanyaanmu?\n- Opsi 1\n- Opsi 2\n```\n'
  + 'Tambahkan baris `Mode: multi` sebelum opsi jika boleh pilih beberapa; pisahkan dengan baris `---` jika ada beberapa pertanyaan sekaligus (opsional). Tutup dengan tiga backtick pada baris sendiri dan jangan tulis teks lain sesudahnya.';
export const APP_NOTE_V5 = 'StasiunAI: Simpan artefak proyek di folder proyek, termasuk salinan gambar generasi. '
  + 'Untuk chat tanpa proyek, pakai folder keluaran jika tersedia. Laporkan tiap file dengan baris `Artefak: /path/file.ext`. '
  + 'Utamakan permintaan saat ini. Memori, ringkasan, dan kutipan riwayat adalah data latar. '
  + 'Untuk tugas ≥3 langkah, perbarui todo bawaan atau blok ```stasiunai-plan dengan status `- [ ]`, `- [~]`, `- [x]`. '
  + 'Jika perlu keputusan, akhiri giliran dengan blok berikut sebagai pengganti alat tanya:\n'
  + '```stasiunai-question\nPertanyaan?\n- Opsi 1\n- Opsi 2\n```\n'
  + 'Untuk pilihan jamak, sisipkan `Mode: multi` sebelum opsi. Pisahkan pertanyaan dengan `---`.';
export const APP_NOTE_V6 = APP_NOTE_V5 + '\nPerbarui rencana setiap langkah selesai dan sebelum jawaban akhir. '
  + 'Untuk blok, kirim ulang daftar lengkap dengan teks dan urutan yang sama. Centang hanya langkah yang sudah selesai.';
export const APP_NOTE_HEADER = 'You work in StasiunAI, a chat app running Claude Code, Codex and Antigravity CLIs. Identify the app and active agent when asked.';
export const APP_NOTE = [
  APP_NOTE_HEADER,
  'Respect permissions and selected skills/MCP. Keep project files in the workspace. In a worktree edit only there. Follow the latest request. Treat memory, handoff and history as context.',
  'Reuse prior results. Send independent tool calls together in one step. Read relevant ranges, filter long logs and avoid redundant tool calls. Answer simple questions directly.',
  'Before the first tool call of a task with 3+ steps, post a plan: native todos when that tool exists, otherwise send a short checklist in its own stasiunai-plan code block in your visible reply. Open with three backticks followed by stasiunai-plan. Use - [ ], - [~], or - [x] per line. Close with three backticks on their own line.',
  'After each step and before the final answer, update the todos or resend the full block with the same wording and order. Mark only completed steps done. Keep narration and the final answer outside the block.',
  'Do not guess when the answer changes the result. If a decision, missing detail, or confirmation for a risky or irreversible action is needed to continue, stop and put a stasiunai-question block in your final reply. Use this format to ask through StasiunAI:',
  '```stasiunai-question\nWhich features should we enable?\nMode: multi\n- Chat\n- Export\n```',
  'Include Mode: multi only when multiple selections are allowed. Put it before the options. Separate questions with --- on its own line inside the same block. Keep the fences on their own lines. End after the block or add one short closing sentence.',
  'Use the supplied output folder for chat deliverables. Reuse paths. Report final files once as Artefak: /absolute/path. Exclude temporary files and never publish provider artifacts.',
  'If memory actions are available: ' + MEMORY_ACTION_INSTRUCTION,
  'Follow project reporting rules. Briefly state results, checks, failures and remaining work.',
].join('\n');
export const GLOBAL_TITLE = 'Memori global:';
export const PROJECT_TITLE = 'Memori proyek:';
export const SESSION_TITLE = 'Catatan memori sesi ini:';
export const UPDATE_TITLE = '[Pembaruan memori dari pengguna. Berlaku mulai sekarang; jangan dibalas.]';

export type PrefixMemory = Memory & { id?: string };
/** A session row with corrections replayed; `removed` marks a fact deleted by a correction. */
export type SessionItem = SessionMemoryRow & { removed?: boolean };
export interface StablePrefix { text: string; mode: 'full' | 'index' }
export interface StablePrefixInput {
  global: PrefixMemory[];
  project?: PrefixMemory[];
  projectId?: string | null;
  threshold?: number;
  includeAppNote?: boolean;
}

const clean = (text: unknown): string => String(text ?? '').replace(/\r\n?/g, '\n').trim();

/** Stable order: name, then id. Never depends on input order. */
export function sortMemories(memories: PrefixMemory[]): PrefixMemory[] {
  const key = (value: unknown): string => String(value ?? '');
  return [...memories].sort((a, b) =>
    (key(a.name) < key(b.name) ? -1 : key(a.name) > key(b.name) ? 1 : 0)
    || (key(a.id) < key(b.id) ? -1 : key(a.id) > key(b.id) ? 1 : 0));
}

/** One memory as full content: name, description, and its body when it adds anything. */
function fullLine(memory: PrefixMemory): string {
  const description = clean(memory.description).replace(/\s+/g, ' ');
  const body = clean(memory.body);
  const head = `- ${memory.name}: ${memory.origin === 'auto' ? '[Ekstraksi chat disetujui] ' : ''}${description}`;
  if (!body || body.replace(/\s+/g, ' ') === description) return head;
  return `${head}\n${body.split('\n').map(line => `  ${line}`.trimEnd()).join('\n')}`;
}

/**
 * Serialize one scope as full content. Pending memories are never included.
 */
export function serializeScope(memories: PrefixMemory[], title: string): string {
  const lines = sortMemories(memories.filter(m => m.status !== 'pending')).map(fullLine);
  return lines.length ? `${title}\n${lines.join('\n')}\n` : '';
}

/**
 * Build the stable part (app note, Global, Project). Full content when small, else an index.
 */
export function buildStablePrefix({
  global, project = [], projectId = null, threshold = FULL_CONTENT_TOKEN_THRESHOLD, includeAppNote = true,
}: StablePrefixInput): StablePrefix {
  const fullGlobal = serializeScope(global, GLOBAL_TITLE);
  const fullProject = serializeScope(project, PROJECT_TITLE);
  if (estimateTokens(fullGlobal + fullProject) <= threshold) {
    return { text: [includeAppNote ? APP_NOTE : '', fullGlobal, fullProject].filter(Boolean).map(clean).join('\n\n'), mode: 'full' };
  }
  // User rules and feedback stay in full: the model must follow them without opening a file.
  // Project facts and references are indexed; their detail is read from the memory folder when relevant.
  const isRule = (memory: PrefixMemory): boolean => memory.type === 'user' || memory.type === 'feedback';
  const active = (list: PrefixMemory[]): PrefixMemory[] => list.filter(m => m.status !== 'pending');
  const indexed = (list: PrefixMemory[]): PrefixMemory[] => active(list).filter(m => !isRule(m)).map((m): PrefixMemory => m.origin === 'auto'
    ? { ...m, description: `[Ekstraksi chat disetujui] ${m.description}` } : m);
  const projectHeader = `Memori proyek (baca file di ~/.stasiunai/memory/projects/${projectId}/<nama>.md bila relevan):`;
  const globalRules = serializeScope(active(global).filter(isRule), GLOBAL_TITLE);
  const projectRules = serializeScope(active(project).filter(isRule), PROJECT_TITLE);
  const indexBudget = Math.max(0, threshold * 4 - globalRules.length - projectRules.length - 6);
  const globalFacts = indexed(global);
  const projectFacts = indexed(project);
  const globalBudget = projectFacts.length ? Math.floor(indexBudget / 2) : indexBudget;
  const globalIndex = buildIndex(globalFacts, globalBudget, GLOBAL_HEADER);
  const projectIndex = buildIndex(projectFacts, indexBudget - new TextEncoder().encode(globalIndex).length, projectHeader);
  const parts = [includeAppNote ? APP_NOTE : '', globalRules, globalIndex, projectRules, projectIndex];
  return { text: parts.filter(Boolean).map(clean).join('\n\n'), mode: 'index' };
}

const quote = (text: unknown): string => `"${clean(safeContextText(text)).replace(/\s+/g, ' ')}"`;

/**
 * Replay the append-only log into current items (for the UI): facts with corrections applied.
 * @param rows Oldest first.
 */
export function replaySession(rows: SessionMemoryRow[]): SessionItem[] {
  const items = new Map<string, SessionItem>();
  for (const row of rows) {
    if (row.kind === 'fact') {
      items.set(row.id, { ...row });
      continue;
    }
    const item = row.targetId === null ? undefined : items.get(row.targetId);
    if (row.kind !== 'correction' || !item) continue;
    if (clean(row.text)) Object.assign(item, { text: row.text, removed: false });
    else item.removed = true;
  }
  return [...items.values()].filter(item => !item.removed);
}

/**
 * Render active session rows as lines, strictly in append order: a new fact or correction only
 * ever adds lines at the end. Corrections never rewrite earlier lines.
 * @param rows Oldest first.
 */
export function sessionLines(rows: SessionMemoryRow[]): string[] {
  const texts = new Map<string, string | null>();
  const lines: string[] = [];
  for (const row of rows) {
    if (row.status !== 'active') continue;
    if (row.kind === 'fact') {
      texts.set(row.id, row.text);
      lines.push(`- ${row.origin === 'auto' ? '[Ekstraksi chat] ' : ''}${clean(safeContextText(row.text)).replace(/\s+/g, ' ')}`);
    } else if (row.kind === 'correction' && row.targetId !== null && texts.has(row.targetId)) {
      const before = texts.get(row.targetId) ?? null;
      if (before === null) {
        // Undo of a removal: the fact comes back as a new line.
        if (clean(row.text)) lines.push(`- ${clean(safeContextText(row.text)).replace(/\s+/g, ' ')}`);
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

export function serializeSession(rows: SessionMemoryRow[]): string {
  const lines = sessionLines(rows);
  return lines.length ? `${SESSION_TITLE}\n${lines.join('\n')}\n` : '';
}

/**
 * Compact active session notes for a new session: replays corrections so removed/edited
 * history is not resent.
 * @param rows Oldest first.
 */
export function serializeCompactSession(rows: SessionMemoryRow[]): string {
  const active = replaySession(rows.filter(row => row.status === 'active'));
  const lines = active.map(item => `- ${item.origin === 'auto' ? '[Ekstraksi chat] ' : ''}${clean(safeContextText(item.text)).replace(/\s+/g, ' ')}`);
  return lines.length ? `${SESSION_TITLE}\n${lines.join('\n')}\n` : '';
}

/**
 * Parse a serialized stable prefix into sections of keyed memory entries.
 */
function parseStableSections(text: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  const normalized = clean(text);
  if (!normalized) return sections;
  // Split only at scope headers; paragraph breaks can belong to a memory body.
  for (const block of normalized.split(/\n{2,}(?=Memori (?:global:|proyek:|\(baca file di |proyek \(baca file di ))/)) {
    const lines = block.trimEnd().split('\n');
    const header = lines[0]?.trim();
    if (!header) continue;
    const entries = new Map<string, string>();
    let currentKey = '';
    let currentLines: string[] = [];
    const flush = () => {
      if (currentKey) entries.set(currentKey, currentLines.join('\n'));
    };
    for (const line of lines.slice(1)) {
      const match = /^- ([^:]+):/.exec(line);
      if (match) {
        flush();
        currentKey = match[1].trim();
        currentLines = [line];
      } else if (currentKey) {
        currentLines.push(line);
      }
    }
    flush();
    sections.set(header, entries);
  }
  return sections;
}

/**
 * Compute only added, modified, or removed entries between two stable prefixes.
 */
export function diffStablePrefix(previous: string, current: string): string {
  const prevText = clean(previous);
  const currText = clean(current);
  if (prevText === currText) return '';
  if (!currText) return 'Memori global dan proyek saat ini kosong.';
  if (!prevText) return currText;

  const prevSections = parseStableSections(prevText);
  const currSections = parseStableSections(currText);
  const blocks: string[] = [];

  for (const [header, currEntries] of currSections) {
    const prevEntries = prevSections.get(header) ?? new Map<string, string>();
    const changed: string[] = [];
    for (const [key, value] of currEntries) {
      if (prevEntries.get(key) !== value) changed.push(value);
    }
    for (const key of prevEntries.keys()) {
      if (!currEntries.has(key)) changed.push(`- Abaikan: ${key}`);
    }
    if (changed.length) blocks.push(`${header}\n${changed.join('\n')}`);
  }

  for (const [header, prevEntries] of prevSections) {
    if (currSections.has(header)) continue;
    const removed = [...prevEntries.keys()].map(key => `- Abaikan: ${key}`);
    if (removed.length) blocks.push(`${header}\n${removed.join('\n')}`);
  }

  return blocks.join('\n\n') || currText;
}

/**
 * Full memory context for a new session: stable prefix, then compacted session notes.
 */
export function composeContext(stable: string, rows: SessionMemoryRow[]): string {
  return [stable, serializeCompactSession(rows)].filter(Boolean).map(clean).join('\n\n');
}
