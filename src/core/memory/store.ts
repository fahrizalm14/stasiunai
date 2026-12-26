// File-backed memory store at ~/.stasiunai/memory: one fact per file plus a derived INDEX.md.
// Writes are atomic, serialized, and skipped when the bytes would not change.

import type { Platform } from '../../platform/contract.js';
import { buildIndex, GLOBAL_HEADER, INDEX_MAX_BYTES } from './index.js';
import { containsSecret } from './secrets.js';
import { normalizeMemory, parseMemory, serializeMemory, type Memory, type MemoryInput } from './format.js';

export interface PutResult {
  action: 'created' | 'updated' | 'unchanged';
  memory: Memory;
  previous: Memory | null;
}

export interface RemoveResult {
  removed: boolean;
  previous: Memory | null;
}

export interface PutOptions {
  keepExisting?: boolean;
  matchNameOnly?: boolean;
}

export interface MemoryStoreOptions {
  /** Absolute memory folder (default ~/.stasiunai/memory). */
  dir?: string | (() => Promise<string> | string);
  /** Index header shape. */
  header?: string;
  maxIndexBytes?: number;
  /** Entry limit. */
  maxEntries?: number;
}

export interface MemoryStore {
  dir: () => Promise<string>;
  list: () => Promise<Memory[]>;
  listActive: () => Promise<Memory[]>;
  get: (name: string) => Promise<Memory | null>;
  put: (input: MemoryInput, options?: PutOptions) => Promise<PutResult>;
  remove: (name: string) => Promise<RemoveResult>;
  undo: (result: PutResult | RemoveResult) => Promise<boolean>;
  search: (query: string) => Promise<Memory[]>;
  index: () => Promise<string>;
}

export const MAX_ENTRIES = 200;
export const MAX_TOTAL_BYTES = 128 * 1024;
const TRASH = '.trash';

export function createMemoryStore(platform: Platform, options: MemoryStoreOptions = {}): MemoryStore {
  const fs = platform.fs;
  const header = options.header ?? GLOBAL_HEADER;
  const maxIndexBytes = options.maxIndexBytes ?? INDEX_MAX_BYTES;
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const active = (m: Memory): boolean => m.status !== 'pending' && !containsSecret(m.description) && !containsSecret(m.body);
  const makeIndex = (list: Memory[]): string => buildIndex(list.filter(active), maxIndexBytes, header);
  let queue: Promise<unknown> = Promise.resolve();

  /** Serialize all mutations so concurrent callers never interleave file writes. */
  function exclusive<T>(task: () => T | Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  async function dir(): Promise<string> {
    if (typeof options.dir === 'function') return options.dir();
    if (options.dir) return options.dir;
    return `${await fs.home()}/.stasiunai/memory`;
  }

  const fileOf = async (name: string): Promise<string> => `${await dir()}/${name}.md`;

  async function writeIfChanged(path: string, text: string): Promise<boolean> {
    if (await fs.exists(path) && (await fs.readText(path)) === text) return false;
    const tmp = `${path}.tmp`;
    await fs.writeText(tmp, text);
    await fs.rename(tmp, path);
    return true;
  }

  async function readAll(): Promise<Memory[]> {
    const root = await dir();
    if (!(await fs.exists(root))) return [];
    const entries = await fs.list(root);
    const memories: Memory[] = [];
    for (const entry of entries) {
      if (!entry.isFile || !entry.name.endsWith('.md') || entry.name === 'INDEX.md') continue;
      const parsed = parseMemory(await fs.readText(`${root}/${entry.name}`));
      if (parsed && `${parsed.name}.md` === entry.name) memories.push(parsed);
    }
    return memories.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function getMemory(name: string): Promise<Memory | null> {
    const path = await fileOf(String(name).toLowerCase());
    return await fs.exists(path) ? parseMemory(await fs.readText(path)) : null;
  }

  async function refreshIndex(memories: Memory[]): Promise<string> {
    const text = makeIndex(memories);
    const path = `${await dir()}/INDEX.md`;
    if (!text) {
      if (await fs.exists(path)) await writeIfChanged(path, '');
      return text;
    }
    await writeIfChanged(path, text);
    return text;
  }

  /** Same normalized description means the same fact under a different name. */
  function findDuplicate(memories: Memory[], next: Memory): Memory | undefined {
    const key = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return memories.find(m => m.name !== next.name && key(m.description) === key(next.description));
  }

  async function putMemory(input: MemoryInput, { keepExisting = false, matchNameOnly = false }: PutOptions = {}): Promise<PutResult> {
    if (containsSecret(input?.description) || containsSecret(input?.body)) {
      throw new Error('Memori mengandung data sensitif.');
    }
    const memory = normalizeMemory(input);
    const all = await readAll();
    const duplicate = matchNameOnly ? undefined : findDuplicate(all, memory);
    const previous = all.find(m => m.name === (duplicate?.name ?? memory.name)) ?? null;
    if (keepExisting && previous) return { action: 'unchanged', memory: previous, previous };
    // Keep provenance of the existing fact when an update does not carry its own.
    const target = normalizeMemory({
      origin: previous?.origin, source: previous?.source, created: previous?.created, approved: previous?.approved,
      ...memory, name: duplicate?.name ?? memory.name,
    });
    const text = serializeMemory(target);
    if (previous && serializeMemory(previous) === text) return { action: 'unchanged', memory: target, previous };

    const others = all.filter(m => m.name !== target.name);
    const total = others.reduce((sum, m) => sum + serializeMemory(m).length, 0) + text.length;
    if (!previous && all.length >= maxEntries) throw new Error('Memori penuh: hapus beberapa memori dulu.');
    if (total > MAX_TOTAL_BYTES) throw new Error('Ukuran total memori melewati batas: hapus beberapa memori dulu.');

    await fs.mkdirp(await dir());
    await writeIfChanged(await fileOf(target.name), text);
    await refreshIndex([...others, target]);
    return { action: previous ? 'updated' : 'created', memory: target, previous };
  }

  async function removeMemory(name: string): Promise<RemoveResult> {
    const key = String(name).toLowerCase();
    const all = await readAll();
    const previous = all.find(m => m.name === key);
    if (!previous) return { removed: false, previous: null };
    const root = await dir();
    await fs.mkdirp(`${root}/${TRASH}`);
    await fs.rename(`${root}/${key}.md`, `${root}/${TRASH}/${key}-${Date.now()}.md`);
    await refreshIndex(all.filter(m => m.name !== key));
    return { removed: true, previous };
  }

  return {
    dir,
    list: readAll,

    /** Memories that may be sent to agents (pending ones wait for approval). */
    async listActive() {
      return exclusive(async () => {
        const all = await readAll();
        await refreshIndex(all);
        return all.filter(active);
      });
    },

    get: getMemory,

    /** Store a fact; serialization keeps edits and undo checks in the same queue. */
    put(input, options) { return exclusive(() => putMemory(input, options)); },

    remove(name) { return exclusive(() => removeMemory(name)); },

    undo(result) {
      return exclusive(async () => {
        if ('action' in result) {
          if (result.action === 'unchanged') return false;
          const current = await getMemory(result.memory.name);
          if (!current || serializeMemory(current) !== serializeMemory(result.memory)) return false;
          if (result.previous) await putMemory(result.previous);
          else await removeMemory(result.memory.name);
          return true;
        }
        if (!result.removed || !result.previous || await getMemory(result.previous.name)) return false;
        await putMemory(result.previous);
        return true;
      });
    },

    async search(query) {
      const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return readAll();
      return (await readAll()).filter(m => {
        const hay = `${m.name} ${m.description} ${m.body}`.toLowerCase();
        return words.every(w => hay.includes(w));
      });
    },

    /** Deterministic index text sent to agents (empty when no memories). */
    async index() {
      return makeIndex(await readAll());
    },
  };
}
