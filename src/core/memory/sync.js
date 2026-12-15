// Sync instructions + memory index into a managed block of each agent's global rules file.
// Cache-friendly by design: stable ordering, no timestamps, writes only when bytes change,
// and mid-conversation edits are deferred (markDirty) until the next flush at a session boundary.

import { normalizeAbsolutePath } from '../scoped-files.js';

export const BEGIN = '<!-- stasiunai:begin -->';
export const END = '<!-- stasiunai:end -->';
export const MAX_BLOCK_BYTES = 8000;
export const AGY_FILE_LIMIT = 24 * 1024;

// Stable on purpose: identical bytes on every sync keep provider prompt caches valid.
export const APP_NOTE = 'StasiunAI menampilkan hasil kerja di panel Artefak dan di chat. Simpan file yang layak dibuka '
  + '(gambar, HTML, Markdown, SVG, PDF) di folder proyek, bukan di folder sementara, lalu sebut path absolutnya di jawaban. '
  + 'Gambar hasil generate yang dipakai proyek: salin ke folder proyek.';

const TARGETS = [
  { agent: 'claude', path: '.claude/CLAUDE.md' },
  { agent: 'codex', path: '.codex/AGENTS.md' },
  { agent: 'agy', path: '.gemini/AGENTS.md' },
];

/**
 * Replace (or append) the managed block. Text outside the markers is never touched.
 * Returns null when markers are corrupt (begin without end, or duplicated).
 * @param {string} current
 * @param {string} block Full block including markers, or '' to remove it.
 * @returns {string|null}
 */
export function applyBlock(current, block) {
  const begins = current.split(BEGIN).length - 1;
  const ends = current.split(END).length - 1;
  if (begins !== ends || begins > 1) return null;
  if (begins === 1) {
    const start = current.indexOf(BEGIN);
    const stop = current.indexOf(END);
    if (stop < start) return null;
    const before = current.slice(0, start);
    const after = current.slice(stop + END.length);
    return block ? `${before}${block}${after}` : `${before.replace(/\n+$/, '\n')}${after.replace(/^\n+/, '')}`;
  }
  if (!block) return current;
  if (!current.trim()) return `${block}\n`;
  return `${current.replace(/\n*$/, '\n\n')}${block}\n`;
}

/**
 * @param {import('../../platform/contract.js').Platform} platform
 * @param {{ memory: ReturnType<import('./store.js').createMemoryStore>, home?: string }} deps
 */
export function createMemorySync(platform, { memory, home }) {
  const fs = platform.fs;
  let revision = 0;
  let writtenRevision = -1;
  let queue = Promise.resolve();

  async function homeDir() {
    return home ?? await fs.home();
  }

  async function buildBlock() {
    const root = await homeDir();
    const instructionsPath = `${root}/.stasiunai/instructions.md`;
    // App note and instructions first (rarely change), index last (changes more): longest stable prefix for caches.
    const instructions = (await fs.exists(instructionsPath) ? await fs.readText(instructionsPath) : '').trim();
    const index = (await memory.index()).trim();
    const body = [APP_NOTE, instructions, index].filter(Boolean).join('\n\n');
    if (!body) return '';
    if (new TextEncoder().encode(body).length > MAX_BLOCK_BYTES) {
      throw new Error('Instruksi dan indeks memori melewati batas blok terkelola (8 KB).');
    }
    return `${BEGIN}\n${body}\n${END}`;
  }

  async function syncAll() {
    const syncingRevision = revision;
    const root = await homeDir();
    const block = await buildBlock();
    /** @type {{agent: string, path: string, status: 'written'|'unchanged'|'skipped', reason?: string, warning?: string}[]} */
    const results = [];
    for (const target of TARGETS) {
      const path = `${root}/${target.path}`;
      const exists = await fs.exists(path);
      const current = exists ? await fs.readText(path) : '';
      const next = applyBlock(current, block);
      if (next === null) {
        results.push({ agent: target.agent, path, status: 'skipped', reason: 'Penanda blok rusak; file tidak diubah.' });
        continue;
      }
      if (next === current || (!exists && !block)) {
        results.push({ agent: target.agent, path, status: 'unchanged' });
        continue;
      }
      await fs.mkdirp(path.slice(0, path.lastIndexOf('/')));
      const tmp = `${path}.stasiunai.tmp`;
      await fs.writeText(tmp, next);
      await fs.rename(tmp, path);
      const warning = target.agent === 'agy' && new TextEncoder().encode(next).length > AGY_FILE_LIMIT
        ? 'File melewati 24 KB, batas Antigravity.' : undefined;
      results.push({ agent: target.agent, path, status: 'written', ...(warning ? { warning } : {}) });
    }
    writtenRevision = syncingRevision;
    return results;
  }

  return {
    /** Record that memory or instructions changed; nothing is written yet (keeps live caches valid). */
    markDirty() { revision++; },
    get isDirty() { return writtenRevision !== revision; },

    /** Write now if dirty (or forced). Call before starting a fresh agent session. */
    flush({ force = false } = {}) {
      const run = queue.then(() => writtenRevision !== revision || force ? syncAll() : []);
      queue = run.then(() => {}, () => {});
      return run;
    },

    /**
     * Link per-project files without duplicating tokens: only create CLAUDE.md -> @AGENTS.md
     * when AGENTS.md exists and CLAUDE.md does not. Never overwrites.
     * @param {string} cwd Absolute project folder.
     */
    async ensureProjectLink(cwd) {
      if (!cwd || cwd === '/' || normalizeAbsolutePath(cwd) !== cwd) return false;
      const agents = `${cwd}/AGENTS.md`;
      const claude = `${cwd}/CLAUDE.md`;
      if (!(await fs.exists(agents))) return false;
      const result = await platform.proc.run('/usr/bin/perl', [
        '-MFcntl=:DEFAULT', '-MErrno=EEXIST', '-e',
        'sysopen(my $file, $ARGV[0], O_WRONLY | O_CREAT | O_EXCL) or exit($! == EEXIST ? 2 : 1); print {$file} "\\@AGENTS.md\\n" or exit 1; close($file) or exit 1;',
        '--', claude,
      ]);
      if (result.code === 2) return false;
      if (result.code !== 0) throw new Error('Gagal membuat CLAUDE.md proyek.');
      return true;
    },
  };
}
