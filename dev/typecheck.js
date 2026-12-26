// Type-check the whole project, then require strict mode in the folders already migrated to TypeScript.
// Strict errors elsewhere are ignored until their folder is migrated and added to STRICT_PATHS.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

/** Migrated folders (ending in '/') and files. */
export const STRICT_PATHS = [
  'src/platform/',
  'src/core/agents/',
  'src/core/types.ts',
  'src/core/store/rows.ts',
  'src/core/documents/',
];

const FILE_ERROR = /^(.+?)\(\d+,\d+\): error TS\d+:/;

/**
 * Split `tsc --pretty false` output into errors inside `paths` and errors without a file, such as a bad config.
 * Indented continuation lines stay with their error.
 * @param {string} output
 * @param {string[]} paths
 */
export function filterStrictErrors(output, paths) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const fatal = [];
  /** @type {string[] | null} */
  let target = null;
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    if (/^\s/.test(line)) {
      if (target) target[target.length - 1] += `\n${line}`;
      continue;
    }
    const file = FILE_ERROR.exec(line)?.[1];
    if (!file) target = fatal;
    else target = paths.some(path => path.endsWith('/') ? file.startsWith(path) : file === path) ? errors : null;
    target?.push(line);
  }
  return { errors, fatal };
}

/** @param {string[]} args */
async function tsc(args) {
  const child = Bun.spawn([process.execPath, 'x', 'tsc', '-p', '.', '--pretty', 'false', ...args], {
    cwd: ROOT, stdout: 'pipe', stderr: 'inherit',
  });
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { output: output.trim(), code };
}

async function main() {
  const missing = STRICT_PATHS.filter(path => !existsSync(join(ROOT, path)));
  if (missing.length) {
    console.error(`STRICT_PATHS lists missing paths: ${missing.join(', ')}`);
    return 1;
  }
  const [base, strict] = await Promise.all([tsc([]), tsc(['--strict'])]);
  if (base.code !== 0) {
    console.error(base.output || `tsc failed with exit code ${base.code}.`);
    return 1;
  }
  const { errors, fatal } = filterStrictErrors(strict.output, STRICT_PATHS);
  if (strict.code !== 0 && !strict.output) fatal.push(`tsc --strict failed with exit code ${strict.code}.`);
  if (!errors.length && !fatal.length) return 0;
  console.error([...fatal, ...errors].join('\n'));
  console.error(`\n${errors.length + fatal.length} strict error(s) in migrated paths.`);
  return 1;
}

if (import.meta.main) process.exit(await main());
