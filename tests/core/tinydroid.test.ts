import { expect, test } from 'bun:test';
import { createTinyDroid, TINYDROID_SERIAL } from '../../src/core/tinydroid.js';
import { createAndroidTargets } from '../../src/core/android-targets.js';
import { ensureExpoGo } from '../../src/core/expo-go.js';
import { createFakePlatform } from '../../src/platform/fake.js';

const DOCKER = '/usr/local/bin/docker', SDK = '/home/Library/Android/sdk';
type Answer = { stdout?: string; stderr?: string; code?: number };

function fixture(answer: (cmd: string, action: string) => Answer | undefined, files: Record<string, string> = {}) {
  const platform = createFakePlatform({ home: '/home', files: { [DOCKER]: '', [SDK + '/platform-tools/adb']: '', ...files } });
  const calls: string[] = [];
  platform.proc.run = async (cmd, args) => {
    const action = args.join(' ');
    calls.push(action);
    return { stdout: '', stderr: '', signal: null, code: 0, truncated: false, ...answer(cmd, action) };
  };
  return { platform, calls };
}
const waiting = { attempts: 3, delay: 0 };

test('TinyDroid starts Docker, builds once, and publishes its ports to this computer only', async () => {
  let docker = false, running = false;
  const { platform, calls } = fixture((_, action) => {
    if (action.includes('Docker')) docker = true;
    if (action.startsWith('run ')) running = true;
    if (action.startsWith('ps ')) return docker ? { stdout: running ? 'running\n' : '' } : { code: 1 };
    if (action.startsWith('image inspect')) return { code: 1 };
  });
  const progress: string[] = [], adb: string[] = [];
  await createTinyDroid(platform, waiting).start(async (...args) => {
    adb.push(args.join(' '));
    return args.includes('getprop') ? '1' : '';
  }, text => progress.push(text));
  expect(progress.map(text => text.split(' ')[0])).toEqual(['Menyalakan', 'Mengunduh', 'Menyalakan', 'Menunggu']);
  const command = calls.find(action => action.startsWith('run '))!;
  expect(command).toContain('--cap-drop ALL');
  expect(command.match(/-p \S+/g)).toEqual(['-p 127.0.0.1:18480:18080', '-p 127.0.0.1:18455:15555']);
  expect(adb[0]).toBe('connect ' + TINYDROID_SERIAL);
});

test('TinyDroid explains a taken port, a second instance, and missing Docker', async () => {
  const adb = async () => '';
  const start = (answer: Parameters<typeof fixture>[0]) => createTinyDroid(fixture(answer).platform, waiting).start(adb, () => {});
  await expect(start((_, action) => action.startsWith('run ') ? { code: 125, stderr: 'Bind: port is already allocated' } : undefined))
    .rejects.toThrow('sedang dipakai');
  await expect(start((_, action) => action.startsWith('logs') ? { stderr: 'tinydroid is already running' } : undefined))
    .rejects.toThrow('TinyDroid lain');
  await expect(createTinyDroid(createFakePlatform({ home: '/home' }), waiting).start(adb, () => {})).rejects.toThrow('Docker Desktop');
});

test('a running TinyDroid that adb forgot is connected again, and a stopped one is not shown as offline', async () => {
  let state = 'running';
  const { platform, calls } = fixture((_, action) => action.startsWith('ps ') ? { stdout: state }
    : action === 'devices -l' && state !== 'running' ? { stdout: `List of devices attached\n${TINYDROID_SERIAL} offline` } : undefined);
  const targets = createAndroidTargets(platform);
  expect((await targets.scan()).devices).toMatchObject([{ id: 'tinydroid', status: 'Memulai', serial: '' }]);
  expect(calls).toContain('connect ' + TINYDROID_SERIAL);
  state = 'exited';
  expect((await targets.scan()).devices).toMatchObject([{ id: 'tinydroid', status: 'Mati', serial: '' }]);
});

test('the refusal of TinyDroid is explained, also when adb reports success', async () => {
  const refusal = 'uiautomator: host.exp.exponent is not debuggable. Tinydroid automates only apps under development.';
  for (const answer of [{ stdout: refusal }, { stderr: refusal, code: 1 }]) {
    const { platform } = fixture(cmd => cmd.endsWith('adb') ? answer : undefined);
    await expect(createAndroidTargets(platform).forDevice(TINYDROID_SERIAL)('exec-out', 'x')).rejects.toThrow('Expo Go tidak termasuk');
  }
  expect(() => createAndroidTargets(fixture(() => undefined).platform).forDevice('10.0.0.1:5555')).toThrow('Serial');
});

test('Expo Go fits the SDK of a nested package, and only comes from the Expo releases', async () => {
  const release = 'https://github.com/expo/expo-go-releases/releases/download/Expo-Go-57.0.9/Expo-Go-57.0.9.apk';
  let url = release;
  const { platform, calls } = fixture((_, action) => action.includes('versions/latest')
    ? { stdout: JSON.stringify({ data: { sdkVersions: { '57.0.0': { androidClientUrl: url } } } }) } : undefined, {
    '/p/package.json': '{}', '/p/apps/mobile/package.json': '{"dependencies":{"expo":"*"}}',
    '/p/apps/mobile/node_modules/expo/package.json': '{"version":"57.0.3"}',
  });
  const adb: string[] = [];
  const install = () => ensureExpoGo(platform, async args => { adb.push(args.join(' ')); return ''; }, 'emulator-5554', '/p', () => {});
  await install();
  expect(adb.at(-1)).toBe('-s emulator-5554 install -r /home/.stasiunai/expo-go/Expo-Go-57.0.9.apk');
  url = 'https://evil.test/a.apk';
  const before = calls.length;
  await expect(install()).rejects.toThrow('tidak ditemukan');
  expect(calls).toHaveLength(before + 1);
  adb.length = 0;
  await ensureExpoGo(platform, async args => { adb.push(args.join(' ')); return 'package:host.exp.exponent'; }, 'emulator-5554', '/p', () => {});
  expect(adb.join()).not.toContain('install');

  // An older SDK is updated, the same one is left alone, and a newer one is never downgraded.
  url = release;
  for (const [version, installs] of [['56.0.2', 1], ['57.0.1', 0], ['58.0.7', 0]] as const) {
    const sent: string[] = [];
    const done = ensureExpoGo(platform, async args => {
      sent.push(args.join(' '));
      return args.includes('dumpsys') ? `  versionName=${version}\n` : args.includes('pm') ? 'package:host.exp.exponent' : '';
    }, 'emulator-5554', '/p', () => {});
    if (version === '58.0.7') await expect(done).rejects.toThrow('terlalu baru');
    else await done;
    expect(sent.filter(item => item.includes('install -r'))).toHaveLength(installs);
  }
});
