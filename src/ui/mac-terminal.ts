// Open a chat folder in the macOS Terminal app, outside StasiunAI.

/**
 * @param {import('../platform/contract.js').Platform} platform
 * @param {string} cwd Absolute, `~`, or `~/...` folder.
 */
export async function openMacTerminal(platform, cwd) {
  const path = cwd === '~' || cwd.startsWith('~/') ? (await platform.fs.home()) + cwd.slice(1) : cwd;
  const result = await platform.proc.run('/usr/bin/open', ['-a', 'Terminal', path]);
  if (result.code !== 0) throw new Error(result.stderr || `open exited with code ${result.code}`);
}
