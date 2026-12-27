import type { Platform } from '../src/platform/contract.js';

function equal(actual: unknown, expected: unknown) {
  if (!Object.is(actual, expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
  }
}

async function rejectsCode(action: () => Promise<unknown>, code: string) {
  try {
    await action();
  } catch (error) {
    equal((error as { code?: string }).code, code);
    return;
  }
  throw new Error(`Expected error ${code}`);
}

/**
 * Forks a `sleep` into its own session, which the group kill cannot reach, and prints its PID.
 * The sleep keeps stdout and stderr open; the leader then runs `after`.
 */
const orphan = (after: string) =>
  `use POSIX (); $| = 1; my $pid = fork; if (!$pid) { POSIX::setsid(); exec '/bin/sleep', '6' } print "$pid\\n"; ${after}`;

export const contractCases = {
  async 'handles text files and Trash'(platform: Platform, home: string) {
    equal(await platform.accessState(), 'granted');
    equal(await platform.requestAccess(), 'granted');
    equal(await platform.fs.home(), home);
    await platform.fs.mkdirp('~/contract/files');
    const from = '~/contract/files/a.txt';
    const to = '~/contract/files/b.txt';
    await rejectsCode(() => platform.fs.readText(from), 'ENOENT');
    await platform.fs.writeText(from, 'Batik 🎨');
    await platform.fs.appendText(from, '\nIndonesia');
    await platform.fs.rename(from, to);
    equal(await platform.fs.exists(from), false);
    equal(await platform.fs.readText(to), 'Batik 🎨\nIndonesia');
    const list = await platform.fs.list('~/contract/files');
    equal(list.length, 1);
    equal(list[0]?.name, 'b.txt');
    equal(list[0]?.isFile, true);
    await platform.fs.trash(to);
    equal(await platform.fs.exists(to), false);
    const trash = await platform.fs.list('~/.Trash');
    const discarded = trash.find(entry => entry.name.includes('b'));
    if (!discarded) throw new Error('Missing trashed file');
    equal(await platform.fs.readText(`~/.Trash/${discarded.name}`), 'Batik 🎨\nIndonesia');
  },
  async 'runs literal arguments and refuses relative commands'(platform: Platform, home: string) {
    await rejectsCode(() => platform.proc.run('printf', ['x']), 'EINVAL');
    await rejectsCode(() => platform.proc.run(`${home}/missing-binary`, []), 'ENOENT');
    const value = 'a ; $(echo b) *';
    equal((await platform.proc.run('/usr/bin/printf', ['%s', value])).stdout, value);
    equal((await platform.proc.run('/bin/pwd', [], { cwd: '~' })).stdout.trim(), home);
    const env = await platform.proc.run('/usr/bin/env', [], { env: { STASIUN_CONTRACT: value } });
    equal(env.stdout.split('\n').includes(`STASIUN_CONTRACT=${value}`), true);
  },
  async 'reads both streams and accepts stdin until EOF'(platform: Platform) {
    const text = 'terima kasih 🎨\n';
    equal((await platform.proc.run('/bin/cat', [], { input: text })).stdout, text);
    const result = await platform.proc.run('/usr/bin/awk', ['BEGIN { print "out"; print "err" > "/dev/stderr"; exit 7 }']);
    equal(result.stdout, 'out\n');
    equal(result.stderr, 'err\n');
    equal(result.code, 7);
  },
  async 'keeps the order of writes that are not awaited'(platform: Platform) {
    const lines = Array.from({ length: 500 }, (_, index) => `${index}\n`);
    const handle = platform.proc.spawn('/bin/cat', []);
    let text = '';
    handle.onOutput('stdout', chunk => { text += chunk; });
    const exited = new Promise<void>((resolve, reject) => {
      handle.onError(reject);
      handle.onExit(() => resolve());
    });
    await Promise.all([...lines.map(line => handle.write(line)), handle.end()]);
    await exited;
    equal(text, lines.join(''));
  },
  async 'caps collected output and kills a process group on timeout'(platform: Platform) {
    const output = await platform.proc.run('/bin/dd', ['if=/dev/zero', 'bs=1048576', 'count=17']);
    equal(output.stdout.length, 16 * 1024 * 1024);
    equal(output.truncated, true);
    // The parent exits before its background child. The child inherits stdout.
    const started = performance.now();
    const result = await platform.proc.run('/bin/sh', ['-c', '/bin/sleep 20 &'], { timeout: 250 });
    equal(result.code, 0);
    equal(performance.now() - started < 5000, true);
    const sleep = await platform.proc.run('/bin/sleep', ['20'], { timeout: 250 });
    equal(sleep.signal, 'SIGKILL');
  },
  async 'streams split UTF-8 before exit'(platform: Platform) {
    const handle = platform.proc.spawn('/bin/sh', ['-c', String.raw`printf '\360\237'; /bin/sleep .1; printf '\216\250'`]);
    let text = '';
    await new Promise<void>((resolve, reject) => {
      handle.onOutput('stdout', chunk => { text += chunk; });
      handle.onError(reject);
      handle.onExit(code => {
        if (code === 0) resolve();
        else reject(new Error(`Unexpected exit ${code}`));
      });
    });
    equal(text, '🎨');
  },
  async 'settles after the timeout while a child in another session holds the pipes'(platform: Platform) {
    // The leader is either still running at the deadline or has already exited.
    for (const after of ['sleep 20', 'exit 0']) {
      const started = performance.now();
      const result = await platform.proc.run('/usr/bin/perl', ['-e', orphan(after)], { timeout: 1000 });
      const elapsed = performance.now() - started;
      const pid = result.stdout.trim();
      // Also fails when the sleep already ended, which means the call waited for it.
      const cleanup = await platform.proc.run('/bin/kill', ['-KILL', pid]);
      equal(/^\d+$/.test(pid), true);
      equal(elapsed < 3000, true);
      equal(cleanup.code, 0);
      equal(result.signal, 'SIGKILL');
      equal(result.code, null);
      equal((await platform.proc.run('/bin/echo', ['next'], { timeout: 2000 })).stdout, 'next\n');
    }
  },
  async 'keeps the end of large output from a command with a timeout'(platform: Platform) {
    const result = await platform.proc.run('/usr/bin/perl', ['-e', 'print "x" x (8 * 1024 * 1024), "END"'], { timeout: 20_000 });
    equal(result.code, 0);
    equal(result.stdout.length, 8 * 1024 * 1024 + 3);
    equal(result.stdout.endsWith('END'), true);
    equal(result.truncated, false);
  },
};
