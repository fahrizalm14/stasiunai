// File-backed memory store at ~/.stasiunai/memory: one fact per file plus a derived INDEX.md.
// Writes are atomic, serialized, and skipped when the bytes would not change.

import { buildIndex, GLOBAL_HEADER, INDEX_MAX_BYTES } from './index.js';
import { containsSecret } from './secrets.js';
import { normalizeMemory, parseMemory, serializeMemory } from './format.js';

/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {import('./format.js').Memory} Memory */
/**
 * @typedef {{
 *   action: 'created'|'updated'|'unchanged',
 *   memory: Memory,
 *   previous: Memory|null,
 * }} PutResult
 */

export const MAX_ENTRIES = 200;
export const MAX_TOTAL_BYTES = 128 * 1024;
const TRASH = '.trash';

/**
 * @param {Platform} platform
 * @param {{ dir?: string|(() => Promise<string>|string), header?: string, maxIndexBytes?: number, maxEntries?: number }} [options]
 *   Absolute memory folder (default ~/.stasiunai/memory), index shape and entry limit.
 */
export function createMemoryStore(platform, options = {}) {
  const fs = platform.fs;
  const header = options.header ?? GLOBAL_HEADER;
  const maxIndexBytes = options.maxIndexBytes ?? INDEX_MAX_BYTES;
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const active = m => m.status !== 'pending' && !containsSecret(m.description) && !containsSecret(m.body);
  const makeIndex = list => buildIndex(list.filter(active), maxIndexBytes, header);
  /** @type {Promise<any>} */
  let queue = Promise.resolve();

  /**
   * Serialize all mutations so concurrent callers never interleave file writes.
   * @template T @param {() => T | Promise<T>} task @returns {Promise<T>}
   */
  function exclusive(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  async function dir() {
    if (typeof options.dir === 'function') return options.dir();
    if (options.dir) return options.dir;
    return `${await fs.home()}/.stasiunai/memory`;
  }

  const fileOf = async name => `${await dir()}/${name}.md`;

  async function writeIfChanged(path, text) {
    if (await fs.exists(path) && (await fs.readText(path)) === text) return false;
    const tmp = `${path}.tmp`;
    await fs.writeText(tmp, text);
    await fs.rename(tmp, path);
    return true;
  }

  async function readAll() {
    const root = await dir();
    if (!(await fs.exists(root))) return [];
    const entries = await fs.list(root);
    const memories = [];
    for (const entry of entries) {
      if (!entry.isFile || !entry.name.endsWith('.md') || entry.name === 'INDEX.md') continue;
      const parsed = parseMemory(await fs.readText(`${root}/${entry.name}`));
      if (parsed && `${parsed.name}.md` === entry.name) memories.push(parsed);
    }
    return memories.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function refreshIndex(memories) {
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
  function findDuplicate(memories, next) {
    const key = text => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    return memories.find(m => m.name !== next.name && key(m.description) === key(next.description));
  }

  async function putMemory(input, { keepExisting = false, matchNameOnly = false } = {}) {
    if (containsSecret(input?.description) || containsSecret(input?.body)) {
      throw new Error('Memori mengandung data sensitif.');
    }
    const memory = normalizeMemory(input);
    const all = await readAll();
    const duplicate = matchNameOnly ? null : findDuplicate(all, memory);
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

  async function removeMemory(name) {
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

    /** @param {string} name */
    async get(name) {
      const path = await fileOf(String(name).toLowerCase());
      return await fs.exists(path) ? parseMemory(await fs.readText(path)) : null;
    },

    /** Store a fact; serialization keeps edits and undo checks in the same queue. */
    put(input, options) { return exclusive(() => putMemory(input, options)); },

    remove(name) { return exclusive(() => removeMemory(name)); },

    undo(result) {
      return exclusive(async () => {
        if ('action' in result) {
          if (result.action === 'unchanged') return false;
          const current = await this.get(result.memory.name);
          if (!current || serializeMemory(current) !== serializeMemory(result.memory)) return false;
          if (result.previous) await putMemory(result.previous);
          else await removeMemory(result.memory.name);
          return true;
        }
        if (!result.removed || !result.previous || await this.get(result.previous.name)) return false;
        await putMemory(result.previous);
        return true;
      });
    },

    /** @param {string} query */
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
