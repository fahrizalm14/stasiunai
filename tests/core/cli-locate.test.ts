import { expect, test } from 'bun:test';
import { isCliMissingError, locateCli } from '../../src/core/agents/cli-locate.js';
import { createFakePlatform } from '../../src/platform/fake.js';

const HOME = '/home/stasiunai';
const DEFAULT_CODEX_JS = `${HOME}/.bun/install/global/node_modules/@openai/codex/bin/codex.js`;

function missingFrom(promise: Promise<unknown>) {
  return promise.then(
    () => { throw new Error('expected ECLIMISSING'); },
    (error: unknown) => error,
  );
}

test('Claude and Antigravity are found in the built-in, common, or login PATH location, in that order', async () => {
  for (const cli of ['claude', 'agy'] as const) {
    const defaultPlatform = createFakePlatform({ installedClis: false, files: { [`${HOME}/.local/bin/${cli}`]: '' } });
    expect((await locateCli(defaultPlatform, cli)).command).toBe(`${HOME}/.local/bin/${cli}`);

    const otherPlatform = createFakePlatform({ installedClis: false, files: { [`/opt/homebrew/bin/${cli}`]: '' } });
    expect(await locateCli(otherPlatform, cli)).toEqual({ command: `/opt/homebrew/bin/${cli}`, prefix: [] });

    const loginPlatform = createFakePlatform({
      installedClis: false,
      loginPath: '/usr/bin:/custom/tools/bin',
      files: { [`/custom/tools/bin/${cli}`]: '' },
    });
    expect((await locateCli(loginPlatform, cli)).command).toBe(`/custom/tools/bin/${cli}`);

    const absent = await missingFrom(locateCli(createFakePlatform({ installedClis: false }), cli));
    expect(isCliMissingError(absent)).toBe(true);
    expect(absent).toMatchObject({ code: 'ECLIMISSING', cli });
  }
});

test('the built-in location wins over a copy in a common folder', async () => {
  const platform = createFakePlatform({
    installedClis: false,
    files: { [`${HOME}/.local/bin/claude`]: '', '/usr/local/bin/claude': '' },
  });
  expect((await locateCli(platform, 'claude')).command).toBe(`${HOME}/.local/bin/claude`);
});

test('Codex runs through Bun when the default Bun and codex.js are installed', async () => {
  const platform = createFakePlatform();
  expect(await locateCli(platform, 'codex')).toEqual({
    command: `${HOME}/.bun/bin/bun`,
    prefix: [DEFAULT_CODEX_JS],
  });
});

test('Codex found elsewhere runs as a plain binary, and a missing Codex reports ECLIMISSING', async () => {
  const otherPlatform = createFakePlatform({ installedClis: false, files: { '/usr/local/bin/codex': '' } });
  expect(await locateCli(otherPlatform, 'codex')).toEqual({ command: '/usr/local/bin/codex', prefix: [] });

  const loginPlatform = createFakePlatform({
    installedClis: false,
    loginPath: '/usr/bin:/opt/codex/bin',
    files: { '/opt/codex/bin/codex': '' },
  });
  expect(await locateCli(loginPlatform, 'codex')).toEqual({ command: '/opt/codex/bin/codex', prefix: [] });

  const absent = await missingFrom(locateCli(createFakePlatform({ installedClis: false }), 'codex'));
  expect(absent).toMatchObject({ code: 'ECLIMISSING', cli: 'codex' });
});

test('Codex removed while its model cache is left behind is reported as missing', async () => {
  // Only the cache remains: the launcher and the binary are both gone.
  const platform = createFakePlatform({
    installedClis: false,
    files: { [`${HOME}/.codex/models_cache.json`]: '{"models":[{"slug":"stale"}]}' },
  });
  expect(await missingFrom(locateCli(platform, 'codex'))).toMatchObject({ code: 'ECLIMISSING', cli: 'codex' });
  expect(await platform.fs.exists(`${HOME}/.codex/models_cache.json`)).toBe(true);
});

test('an explicit command is returned as is and must be absolute', async () => {
  const platform = createFakePlatform({ installedClis: false });
  expect(await locateCli(platform, 'agy', { command: '/custom/agy' })).toEqual({ command: '/custom/agy', prefix: [] });
  await expect(locateCli(platform, 'agy', { command: 'agy' })).rejects.toMatchObject({ code: 'EINVAL' });
});

test('when all three CLIs are missing, each one reports its own ECLIMISSING', async () => {
  const platform = createFakePlatform({ installedClis: false });
  const errors = await Promise.all((['claude', 'codex', 'agy'] as const).map(cli => missingFrom(locateCli(platform, cli))));
  expect(errors.map(error => (error as { cli: string }).cli)).toEqual(['claude', 'codex', 'agy']);
  expect(errors.every(isCliMissingError)).toBe(true);
});

test('a CLI installed after a miss is found on the next lookup, without a restart', async () => {
  const platform = createFakePlatform({ installedClis: false });
  expect(isCliMissingError(await missingFrom(locateCli(platform, 'claude')))).toBe(true);
  await platform.fs.mkdirp(`${HOME}/.local/bin`);
  await platform.fs.writeText(`${HOME}/.local/bin/claude`, '');
  expect((await locateCli(platform, 'claude')).command).toBe(`${HOME}/.local/bin/claude`);
});

test('a failed login PATH probe counts as not found', async () => {
  const platform = createFakePlatform({ installedClis: false });
  const original = platform.proc.run.bind(platform.proc);
  platform.proc.run = async (cmd, args, opts) => {
    if (cmd === '/usr/bin/env') throw new Error('probe failed');
    return original(cmd, args, opts);
  };
  expect(isCliMissingError(await missingFrom(locateCli(platform, 'agy')))).toBe(true);
});
