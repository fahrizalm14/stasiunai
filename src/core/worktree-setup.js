// Tokenize and run a project's worktree setup command without a shell.

/** @typedef {import('../platform/contract.js').Platform} Platform */

export const SETUP_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_CHARS = 12_000;

/**
 * Split a command line into argv, honoring single/double quotes and backslash escapes.
 * @param {string} command
 * @returns {string[]}
 */
export function parseCommandLine(command) {
  if (typeof command !== 'string') throw new Error('Perintah setup tidak valid.');
  const text = command.trim();
  if (!text || text.length > 500) throw new Error('Perintah setup tidak valid.');
  /** @type {string[]} */
  const args = [];
  let current = '';
  let token = false;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (/[\0\r\n]/.test(char)) throw new Error('Perintah setup tidak valid.');
    if (quote === "'") {
      if (char === "'") quote = '';
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = '';
      } else if (char === '\\' && i + 1 < text.length && /["\\]/.test(text[i + 1])) {
        current += text[++i];
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      token = true;
    } else if (char === '\\') {
      if (i + 1 >= text.length) throw new Error('Perintah setup tidak valid.');
      current += text[++i];
      token = true;
    } else if (/\s/.test(char)) {
      if (token) {
        args.push(current);
        current = '';
        token = false;
      }
    } else {
      current += char;
      token = true;
    }
  }
  if (quote) throw new Error('Perintah setup tidak valid.');
  if (token) args.push(current);
  if (!args.length || args.some(arg => !arg.length)) throw new Error('Perintah setup tidak valid.');
  return args;
}

/**
 * Run a setup command in the worktree folder. Output is returned for a work step, never executed by a shell.
 * @param {Platform} platform @param {{cwd: string, command: string, timeout?: number}} input
 * @returns {Promise<{command: string, ok: boolean, code: number|null, signal: string|null, output: string}>}
 */
export async function runSetupCommand(platform, { cwd, command, timeout = SETUP_TIMEOUT_MS }) {
  const argv = parseCommandLine(command);
  const result = await platform.proc.run('/usr/bin/env', argv, { cwd, timeout });
  const raw = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  const output = raw.length > MAX_OUTPUT_CHARS ? `${raw.slice(0, MAX_OUTPUT_CHARS)}\n… keluaran dipotong` : raw;
  return {
    command: command.trim(), ok: result.code === 0 && !result.signal,
    code: result.code, signal: result.signal, output,
  };
}
