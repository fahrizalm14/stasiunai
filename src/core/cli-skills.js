import { decodeFileText, readBoundedFile, realPath } from './scoped-files.js';

const limit = 128 * 1024;
const names = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

/** @param {import('../platform/contract.js').Platform} platform */
export async function skillStore(platform, agent, projectRoot = '') {
  if (!['claude', 'codex', 'agy', 'app'].includes(agent)) throw new Error('Agen tidak valid.');
  const home = await platform.fs.home();
  const root = await realPath(platform, projectRoot || home);
  const folder = agent === 'app' ? '.stasiunai' : agent === 'claude' ? '.claude' : agent === 'agy' && !projectRoot ? '.gemini/config' : '.agents';
  const base = root + '/' + folder + '/skills';
  async function resolve(name = '', create = false) {
    if (name && (!names.test(name) || name.length > 64)) throw new Error('Nama skill harus berupa huruf kecil, angka, dan tanda hubung.');
    let dir = root;
    for (const part of [...folder.split('/'), 'skills', ...(name ? [name] : [])]) {
      const entry = (await platform.fs.list(dir)).find(file => file.name === part);
      dir += '/' + part;
      if (!entry && !create) return '';
      if (!entry) await platform.fs.mkdirp(dir);
      else if (entry.isSymbolicLink || !entry.isDirectory) throw new Error('Folder skill harus berupa direktori biasa.');
      if (await realPath(platform, dir) !== dir) throw new Error('Folder skill tidak aman.');
    }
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
    base, read,
    async list() {
      if (!await resolve()) return [];
      return (await platform.fs.list(base)).filter(item => item.isDirectory && !item.isSymbolicLink && names.test(item.name)).map(item => item.name).sort();
    },
    async save(name, text, previous = null) {
      if (root === '/' || (agent !== 'app' && (!projectRoot || root === home))) throw new Error('Pilih folder proyek khusus untuk menyimpan skill.');
      if (agent === 'app' && name === 'create_skills') throw Error('Skill bawaan tidak dapat diubah.');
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
