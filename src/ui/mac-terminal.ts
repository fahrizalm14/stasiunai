// Open a chat folder in the macOS Terminal app, outside StasiunAI.

import type { Platform } from '../platform/contract.js';

/** Open `cwd` (absolute, `~`, or `~/...`) in macOS Terminal. */
export async function openMacTerminal(platform: Platform, cwd: string): Promise<void> {
  const path = cwd === '~' || cwd.startsWith('~/') ? (await platform.fs.home()) + cwd.slice(1) : cwd;
  const result = await platform.proc.run('/usr/bin/open', ['-a', 'Terminal', path]);
  if (result.code !== 0) throw new Error(result.stderr || `open exited with code ${result.code}`);
}
