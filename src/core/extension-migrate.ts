// One-time copy of project skills/MCP from the old in-repo `<project>/.stasiunai` into ~/.stasiunai/projects/<id>.
// The old folder is left untouched (the user decides whether to delete it); only regular files are copied.
import type { DirEntry, Platform } from '../platform/contract.js';
import { isBuiltinSkill } from './builtin-skills.js';
import { decodeFileText, readBoundedFile, realPath } from './scoped-files.js';
import { field } from './untrusted.js';

const limit = 128 * 1024;
const names = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

async function entries(platform: Platform, dir: string): Promise<DirEntry[]> {
  try { return await platform.fs.list(dir); } catch (error) {
    const code = field(error, 'code');
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

async function readSmall(platform: Platform, path: string): Promise<string | null> {
  const data = await readBoundedFile(platform, path, limit);
  return data.truncated ? null : decodeFileText(data.base64);
}

/**
 * Copy legacy files when the new location does not exist yet. Returns true when something was copied.
 * @param legacy old `<project>/.stasiunai`
 * @param target new folder
 */
export async function migrateLegacyExtensions(platform: Platform, legacy: string, target: string): Promise<boolean> {
  const fs = platform.fs;
  if (!legacy || await fs.exists(target)) return false;
  const parent = legacy.slice(0, legacy.lastIndexOf('/'));
  const entry = (await entries(platform, parent)).find(f => f.name === '.stasiunai');
  if (!entry?.isDirectory || entry.isSymbolicLink || await realPath(platform, legacy) !== legacy) return false;
  const files: [string, string][] = [];
  const top = await entries(platform, legacy);
  const mcp = top.find(f => f.name === 'mcp.json');
  if (mcp?.isFile && !mcp.isSymbolicLink) {
    const text = await readSmall(platform, legacy + '/mcp.json');
    if (text !== null) files.push(['mcp.json', text]);
  }
  const skills = top.find(f => f.name === 'skills');
  if (skills?.isDirectory && !skills.isSymbolicLink) {
    for (const dir of await entries(platform, legacy + '/skills')) {
      if (!dir.isDirectory || dir.isSymbolicLink || !names.test(dir.name) || isBuiltinSkill(dir.name)) continue;
      const file = (await entries(platform, legacy + '/skills/' + dir.name)).find(f => f.name === 'SKILL.md');
      if (!file?.isFile || file.isSymbolicLink) continue;
      const text = await readSmall(platform, legacy + '/skills/' + dir.name + '/SKILL.md');
      if (text !== null) files.push(['skills/' + dir.name + '/SKILL.md', text]);
    }
  }
  if (!files.length) return false;
  for (const [path, text] of files) {
    const full = target + '/' + path;
    await fs.mkdirp(full.slice(0, full.lastIndexOf('/')));
    await fs.writeText(full, text);
  }
  return true;
}
