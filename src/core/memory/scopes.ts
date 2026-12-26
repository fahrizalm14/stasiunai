// Three memory scopes behind one API:
// - session: append-only rows in SQLite, tied to one conversation (every new memory starts here);
// - project: Markdown files in ~/.stasiunai/memory/projects/<id>/;
// - global: Markdown files in ~/.stasiunai/memory/.
// Memories only move up (session -> project -> global) through promote(), an explicit user action.

import type { Platform } from '../../platform/contract.js';
import type { SessionMemoryInput, SessionMemoryRow } from '../store/session-memories.js';
import { createMemoryStore, type MemoryStore, type PutResult } from './store.js';
import { buildStablePrefix, replaySession, type SessionItem, type StablePrefix } from './prefix.js';
import { containsSecret } from './secrets.js';
import { GLOBAL_MAX, PROJECT_MAX, SESSION_MAX, SESSION_TEXT_MAX } from './limits.js';

const PROJECT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const PROJECT_INDEX_MAX_BYTES = 3000;
export const SECRET_ERROR = 'Berisi data sensitif, tidak disimpan.';

/** The subset of the SQLite repo that holds session rows. */
export interface MemoryRepo {
  addSessionMemory: (input: SessionMemoryInput) => Promise<SessionMemoryRow>;
  listSessionMemories: (conversationId: string) => Promise<SessionMemoryRow[]>;
  deletePendingSessionMemory: (id: string) => Promise<boolean>;
}

export interface MemoryScopesOptions {
  /** Absolute ~/.stasiunai folder (defaults to the real one). */
  root?: string;
  /** SQLite repo holding session rows. */
  repo?: MemoryRepo;
}

export interface SessionAddMeta {
  status?: 'pending' | 'active';
  origin?: 'auto' | 'manual';
  suggestedScope?: 'project' | 'global' | null;
}

export type SessionAddResult =
  | { action: 'unchanged'; row: SessionItem }
  | { action: 'created'; row: SessionMemoryRow };

export interface SessionEditResult {
  action: 'updated' | 'unchanged';
  previous: string;
}

export interface SessionRemoveResult {
  removed: boolean;
  previous: string | null;
}

export interface SessionScope {
  rows: () => Promise<SessionMemoryRow[]>;
  list: () => Promise<SessionItem[]>;
  add: (text: string, meta?: SessionAddMeta) => Promise<SessionAddResult>;
  edit: (id: string, text: string) => Promise<SessionEditResult>;
  remove: (id: string) => Promise<SessionRemoveResult>;
  restore: (id: string, text: string) => Promise<SessionMemoryRow>;
  approve: (id: string) => Promise<SessionMemoryRow | null>;
  dismiss: (id: string) => Promise<boolean>;
}

/** A memory reference: a session fact, or a project fact to move to global. */
export type MemoryRef =
  | { scope: 'session'; id: string; conversationId: string; source?: string }
  | { scope: 'project'; name: string; projectId: string };

export interface PromoteResult extends PutResult {
  from: 'session' | 'project';
  to: 'project' | 'global';
  sessionText?: string;
}

export interface MemoryScopes {
  global: MemoryStore;
  project: (projectId: string) => MemoryStore;
  session: (conversationId: string) => SessionScope;
  promote: (memory: MemoryRef, target: 'project' | 'global', context?: { projectId?: string | null }) => Promise<PromoteResult>;
  stablePrefix: (projectId: string | null | undefined, options?: { includeAppNote?: boolean }) => Promise<StablePrefix>;
}

const oneLine = (text: unknown): string => String(text ?? '').replace(/\s+/g, ' ').trim();
const sameText = (text: unknown): string => oneLine(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Local, token-free name for a fact. */
export function slugFor(text: string): string {
  const clean = oneLine(text);
  let hash = 0;
  for (const ch of clean) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  const slug = clean.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 32).replace(/-+$/, '') || 'catatan';
  return `${slug}-${hash.toString(36).slice(0, 4)}`;
}

export function createMemoryScopes(platform: Platform, options: MemoryScopesOptions = {}): MemoryScopes {
  const memoryDir = async (): Promise<string> => `${options.root ?? `${await platform.fs.home()}/.stasiunai`}/memory`;
  const globalStore = createMemoryStore(platform, { dir: memoryDir, maxEntries: GLOBAL_MAX });
  const cache = new Map<string, MemoryStore>();
  const repo = options.repo;

  function project(projectId: string): MemoryStore {
    if (!PROJECT_ID_RE.test(String(projectId))) throw new Error('ID proyek tidak valid untuk memori.');
    let store = cache.get(projectId);
    if (!store) {
      store = createMemoryStore(platform, {
        dir: async () => `${await memoryDir()}/projects/${projectId}`,
        header: `Memori proyek (baca file di ~/.stasiunai/memory/projects/${projectId}/<nama>.md bila relevan):`,
        maxIndexBytes: PROJECT_INDEX_MAX_BYTES,
        maxEntries: PROJECT_MAX,
      });
      cache.set(projectId, store);
    }
    return store;
  }

  function session(conversationId: string): SessionScope {
    if (!repo) throw new Error('Memori sesi membutuhkan penyimpanan percakapan.');
    const rows = (): Promise<SessionMemoryRow[]> => repo.listSessionMemories(conversationId);
    const find = async (id: string): Promise<SessionItem | null> => replaySession(await rows()).find(item => item.id === id) ?? null;
    const correct = (targetId: string, text: string): Promise<SessionMemoryRow> =>
      repo.addSessionMemory({ conversationId, kind: 'correction', targetId, text });

    return {
      rows,
      /** Current items (corrections applied), pending ones included. */
      async list() { return replaySession(await rows()); },

      /** Every new memory is born here. Rejects secrets, dedupes by text. */
      async add(text, { status = 'active', origin = 'manual', suggestedScope = null }: SessionAddMeta = {}) {
        if (containsSecret(text)) throw new Error(SECRET_ERROR);
        const clean = oneLine(text).slice(0, SESSION_TEXT_MAX);
        if (!clean) throw new Error('Isi memori wajib diisi.');
        const items = replaySession(await rows());
        const same = items.find(item => sameText(item.text) === sameText(clean));
        if (same) return { action: 'unchanged', row: same };
        if (items.length >= SESSION_MAX) throw new Error('Memori sesi penuh: hapus beberapa memori dulu.');
        const scope = suggestedScope === 'project' || suggestedScope === 'global' ? suggestedScope : null;
        const row = await repo.addSessionMemory({ conversationId, text: clean, status, origin, suggestedScope: scope });
        return { action: 'created', row };
      },

      /** Edit = a correction appended at the end. */
      async edit(id: string, text: string): Promise<SessionEditResult> {
        if (containsSecret(text)) throw new Error(SECRET_ERROR);
        const clean = oneLine(text).slice(0, SESSION_TEXT_MAX);
        if (!clean) throw new Error('Isi memori wajib diisi.');
        const item = await find(id);
        if (!item) throw new Error('Memori tidak ditemukan.');
        if (item.status === 'pending') throw new Error('Setujui memori ini dulu sebelum mengeditnya.');
        if (oneLine(item.text) === clean) return { action: 'unchanged', previous: item.text };
        await correct(id, clean);
        return { action: 'updated', previous: item.text };
      },

      /** Delete = an empty correction appended at the end; undo appends the old text again. */
      async remove(id: string): Promise<SessionRemoveResult> {
        const item = await find(id);
        if (!item) return { removed: false, previous: null };
        if (item.status === 'pending') {
          await repo.deletePendingSessionMemory(id);
          return { removed: true, previous: null };
        }
        await correct(id, '');
        return { removed: true, previous: item.text };
      },

      restore(id: string, text: string): Promise<SessionMemoryRow> { return correct(id, oneLine(text)); },

      /** Approve a pending extraction: it is appended as a new active fact (keeps the log append-only). */
      async approve(id: string): Promise<SessionMemoryRow | null> {
        const item = await find(id);
        if (!item || item.status !== 'pending') return null;
        if (containsSecret(item.text)) throw new Error(SECRET_ERROR);
        const row = await repo.addSessionMemory({
          conversationId, text: item.text, status: 'active', origin: item.origin, suggestedScope: item.suggestedScope,
        });
        await repo.deletePendingSessionMemory(id);
        return row;
      },

      /** Dismiss a pending extraction (never sent, so it can be removed in place). */
      dismiss(id: string): Promise<boolean> { return repo.deletePendingSessionMemory(id); },
    };
  }

  return {
    global: globalStore,
    project,
    session,

    /**
     * Move a memory one scope up. Deduped against the target (same description = same fact).
     */
    async promote(memory: MemoryRef, target: 'project' | 'global', { projectId = null }: { projectId?: string | null } = {}): Promise<PromoteResult> {
      const to = target === 'global' ? globalStore : target === 'project' && projectId ? project(projectId) : null;
      if (!to) throw new Error('Lingkup tujuan tidak valid.');
      if (memory.scope === 'session') {
        const store = session(memory.conversationId);
        const item = (await store.list()).find(row => row.id === memory.id);
        if (!item) throw new Error('Memori tidak ditemukan.');
        if (item.status === 'pending') throw new Error('Setujui memori ini dulu.');
        const result = await to.put({
          name: slugFor(item.text), type: target === 'global' ? 'user' : 'project',
          description: item.text.slice(0, 140), body: item.text,
          origin: item.origin, approved: true, source: memory.source ?? memory.conversationId, created: item.createdAt,
        });
        await store.remove(item.id);
        return { ...result, from: 'session', to: target, previous: result.previous, sessionText: item.text };
      }
      if (memory.scope === 'project' && target === 'global') {
        const from = project(memory.projectId);
        const item = await from.get(memory.name);
        if (!item) throw new Error('Memori tidak ditemukan.');
        if (item.status === 'pending') throw new Error('Setujui memori ini dulu.');
        const result = await to.put({ ...item, type: item.type === 'project' ? 'user' : item.type });
        await from.remove(item.name);
        return { ...result, from: 'project', to: target };
      }
      throw new Error('Memori hanya bisa dinaikkan ke lingkup yang lebih luas.');
    },

    /** Stable prefix (app note, Global, Project) from active memories only. */
    async stablePrefix(projectId: string | null | undefined, { includeAppNote = true } = {}): Promise<StablePrefix> {
      const projectMemories = projectId ? await project(projectId).listActive() : [];
      return buildStablePrefix({ global: await globalStore.listActive(), project: projectMemories, projectId, includeAppNote });
    },
  };
}
