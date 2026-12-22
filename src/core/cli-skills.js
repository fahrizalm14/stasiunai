import { isBuiltinSkill } from './builtin-skills.js';
import { decodeFileText, readBoundedFile, realPath } from './scoped-files.js';

const limit = 128 * 1024;
const names = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

/**
 * Home-relative folder for a project's StasiunAI skills and MCP config, so nothing is written into the repo.
 * Readable folder name plus a FNV-1a hash of the absolute path keeps same-named projects apart.
 * @param {string} projectRoot absolute project path
 */
export function appProjectFolder(projectRoot) {
  let hash = 0x811c9dc5;
  for (const char of projectRoot) hash = Math.imul(hash ^ char.codePointAt(0), 0x01000193) >>> 0;
  const name = (projectRoot.split('/').filter(Boolean).at(-1) ?? '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
  return '.stasiunai/projects/' + name + '-' + hash.toString(16).padStart(8, '0');
}

/** @param {import('../platform/contract.js').Platform} platform */
export async function skillStore(platform, agent, projectRoot = '') {
  if (!['claude', 'codex', 'agy', 'app'].includes(agent)) throw new Error('Agen tidak valid.');
  const home = await platform.fs.home();
  const project = await realPath(platform, projectRoot || home);
  // App-scoped project skills live under ~/.stasiunai/projects/<id>; `legacy` is the old in-repo folder.
  const inHome = agent === 'app' && Boolean(projectRoot);
  const root = inHome ? await realPath(platform, home) : project;
  const folder = inHome ? appProjectFolder(project) : agent === 'app' ? '.stasiunai' : agent === 'claude' ? '.claude' : agent === 'agy' && !projectRoot ? '.gemini/config' : '.agents';
  const base = root + '/' + folder + '/skills';
  const legacy = inHome ? project + '/.stasiunai' : '';
  async function resolve(name = '', create = false) {
    if (name && (!names.test(name) || name.length > 64)) throw new Error('Nama skill harus berupa huruf kecil, angka, dan tanda hubung.');
    let dir = root;
    for (const part of [...folder.split('/'), 'skills', ...(name ? [name] : [])]) {
      const entry = (await platform.fs.list(dir)).find(file => file.name === part);
      dir += '/' + part;
      if (!entry && !create) return '';
      if (!entry) await platform.fs.mkdirp(dir);
      else if (entry.isSymbolicLink || !entry.isDirectory) throw new Error('Folder skill harus berupa direktori biasa.');
    }
    // Every existing segment was checked with lstat above, so one realpath on the leaf catches any remaining swap.
    if (await realPath(platform, dir) !== dir) throw new Error('Folder skill tidak aman.');
    return dir;
  }
  async function read(name) {
    if (!name) throw new Error('Isi nama skill.');
    const dir = await resolve(name);
    if (!dir) return null;
    const file = (await platform.fs.list(dir)).find(item => item.name === 'SKILL.md');
    if (!file) return null;
    if (file.isSymbolicLink || !file.isFile) throw new Error('SKILL.md harus berupa file biasa.');
    const result = await readBoundedFile(platform, dir + '/SKILL.md', limit);
    if (result.truncated) throw new Error('Ukuran maksimum 128 KiB.');
    return decodeFileText(result.base64);
  }
  return {
    base, read, legacy,
    async list() {
      if (!await resolve()) return [];
      return (await platform.fs.list(base)).filter(item => item.isDirectory && !item.isSymbolicLink && names.test(item.name)).map(item => item.name).sort();
    },
    async save(name, text, previous = null) {
      if (root === '/' || (agent !== 'app' && (!projectRoot || root === home))) throw new Error('Pilih folder proyek khusus untuk menyimpan skill.');
      if (agent === 'app' && isBuiltinSkill(name)) throw Error('Skill bawaan tidak dapat diubah.');
      if (agent === 'app' && text === null) {
        if (!previous || await read(name) !== previous) throw Error('Skill berubah. Buka ulang.');
        return platform.fs.trash(base + '/' + name + '/SKILL.md');
      }
      const header = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1] || '';
      if (header.match(/^name:[ \t]*(.+)$/m)?.[1].trim() !== name || !/^description:[ \t]*\S/m.test(header)) {
        throw new Error('Lengkapi name sesuai nama folder dan description di awal SKILL.md.');
      }
      if (new TextEncoder().encode(text).length > limit) throw new Error('Ukuran maksimum 128 KiB.');
      if (await read(name) !== previous) throw new Error('Skill sudah ada atau berubah. Buka ulang sebelum menyimpan.');
      const dir = await resolve(name, true);
      const temp = dir + '/.stasiun-' + crypto.randomUUID();
      await platform.fs.writeText(temp, text);
      try {
        if (await read(name) !== previous) throw new Error('Skill berubah saat disimpan.');
        await platform.fs.rename(temp, dir + '/SKILL.md');
      } catch (error) {
        await platform.fs.trash(temp).catch(() => {});
        throw error;
      }
    },
  };
}
