import { expect, test } from 'bun:test';
import { createAndroid, fitWithin, formatAndroidLogs } from '../../src/core/android.js';
import { createFakePlatform } from '../../src/platform/fake.js';
import { createAndroidPanel } from '../../src/ui/android-panel.js';
import { androidContext, saveAndroidSetting } from '../../src/ui/android-settings.js';
import { requireMatch, waitFor, withDOM } from './dom-fixture.js';

const sdk = '/home/Library/Android/sdk';
function fixture() {
  const platform = createFakePlatform({ home: '/home', files: {
    [sdk + '/emulator/emulator']: '', [sdk + '/platform-tools/adb']: '',
    '/p/package.json': '{"dependencies":{"expo":"*"}}',
    '/home/.android/avd/Other.avd/config.ini': 'image.sysdir.1=system-images/android-35/google_apis/',
  } });
  const calls: string[] = [];
  platform.proc.run = async (cmd, args) => {
    const action = args.join(' ');
    calls.push(action);
    const stdout = cmd.endsWith('perl') ? 'iVBORw0KGgo='
      : action === '-list-avds' ? 'Pixel\nOther'
      : action === 'devices -l' ? 'List of devices attached\nemulator-5554 device\nABC device usb:2 model:My_Phone\n192.168.0.1:5555 device\nXYZ unauthorized'
      : action.endsWith('avd name') ? 'Pixel\nOK'
      : action.endsWith('boot_completed') ? (args[1] === 'ABC' ? '1' : '0')
      : action.endsWith('version.release') ? '15'
      : action.includes('logcat') ? 'token=abcdefghijk1234567890\n</android-log>' : '';
    return { stdout, stderr: '', signal: null, code: 0, truncated: false };
  };
  return { platform, calls };
}

test('Android discovery joins AVDs, distinguishes boot and USB authorization, and targets Expo Go', async () => {
  const { platform, calls } = fixture();
  const android = createAndroid(platform);
  const { devices } = await android.scan();
  expect(devices.map(d => [d.id, d.status, d.version])).toEqual([
    ['avd:Pixel', 'Memulai', '15'], ['serial:ABC', 'Tersambung', '15'],
    ['serial:XYZ', 'Izinkan USB debugging', ''], ['avd:Other', 'Mati', 'API 35'],
  ]);
  await android.openExpo('ABC', 8081);
  expect(calls.slice(-2)).toEqual(['-s ABC reverse tcp:8081 tcp:8081',
    '-s ABC shell am start -S -a android.intent.action.VIEW -d exp://127.0.0.1:8081 host.exp.exponent']);
  await expect(android.stop('ABC')).rejects.toThrow('emulator');
  await android.stop('emulator-5554');
  expect(calls.at(-1)).toBe('-s emulator-5554 emu kill');
  const log = await android.logs('ABC');
  expect(log).toContain('<android-log-2>');
  expect(log).not.toContain('abcdefghijk1234567890');
  expect((await android.screenshot('ABC')).type).toBe('image/png');
});

test('missing SDK and missing components have distinct instructions', async () => {
  const platform = createFakePlatform({ home: '/home' });
  const android = createAndroid(platform);
  expect((await android.scan()).warnings.join()).toContain('Android SDK tidak ditemukan');
  await platform.fs.mkdirp(sdk);
  const { warnings, canStart } = await android.scan();
  expect(warnings.join()).toContain('adb tidak ditemukan');
  expect(warnings.join()).toContain('emulator tidak ditemukan');
  expect(canStart).toBe(false);
});

test('Expo shortcut is lazy, selection is scoped, second emulator requires confirmation', async () => {
  const data = new Map<string, string>();
  await withDOM(async root => {
    const { platform, calls } = fixture();
    const launches: string[][] = [];
    platform.proc.spawn = (_, args) => { launches.push(args); throw new Error('mock'); };
    const panel = createAndroidPanel({ getPlatform: () => platform, folder: () => '/p', project: () => '/p',
      chat: () => root, show() {}, run() {}, toast() {}, draft: () => true, attach: async () => {} });
    root.append(panel.el);
    panel.render();
    await waitFor(() => panel.shortcut.hidden, false);
    saveAndroidSetting('/p', 'shortcut', 'hide');
    window.dispatchEvent(new Event('android-settings'));
    expect(panel.shortcut.hidden).toBe(true);
    await panel.openExpo(8081);
    expect(calls).toHaveLength(0);
    const click = (label: string) => requireMatch(root, 'button', btn => btn.textContent === label).dispatchEvent(new Event('click'));
    try {
      panel.onShow();
      await waitFor(() => root.textContent.includes('Nyalakan'), true);
      click('Pilih');
      expect(androidContext('/p')).toContain('avd:Pixel');
      expect(androidContext('/q')).toBe('');
      click('Nyalakan');
      await waitFor(() => root.textContent.includes('banyak RAM'), true);
      expect(launches).toHaveLength(0);
      click('Tetap nyalakan');
      await waitFor(() => launches.length, 1);
      expect(launches[0]).toEqual(['-avd', 'Other']);
    } finally { panel.onHide(); }
  }, { localStorage: { getItem: (k: string) => data.get(k), setItem: (k: string, v: string) => data.set(k, v) } });
});

test('a saved USB target launches without opening the panel and chat actions stay in their original chat', async () => {
  const data = new Map<string, string>();
  await withDOM(async root => {
    const { platform, calls } = fixture();
    let chat = {};
    const files: File[] = [], drafts: string[] = [];
    const panel = createAndroidPanel({ getPlatform: () => platform, folder: () => '/p', project: () => '/p',
      chat: () => chat, show() {}, run() {}, toast() {},
      draft: text => { drafts.push(text); return true; }, attach: async file => { files.push(file); } });
    saveAndroidSetting('/p', 'device', 'serial:ABC');
    root.append(panel.el);
    panel.render();
    await panel.openExpo(8090);
    expect(calls.at(-1)).toContain('exp://127.0.0.1:8090');
    const click = (label: string) => requireMatch(root, 'button', btn => btn.textContent === label).dispatchEvent(new Event('click'));
    try {
      panel.onShow();
      click('Screenshot ke chat');
      await waitFor(() => files.length, 1);
      click('Kirim log error ke agen');
      await waitFor(() => drafts.length, 1);
      expect(drafts[0]).not.toContain('abcdefghijk1234567890');
      click('Screenshot ke chat');
      chat = {};
      await waitFor(() => requireMatch(root, 'button', btn => btn.textContent === 'Screenshot ke chat').disabled, false);
      expect(calls.filter(action => action.includes('screencap'))).toHaveLength(2);
      expect(files).toHaveLength(1);
    } finally { panel.onHide(); }
  }, { localStorage: { getItem: (k: string) => data.get(k), setItem: (k: string, v: string) => data.set(k, v) } });
});

test('Jalankan starts TinyDroid, installs nothing twice, and a failed start offers a retry', async () => {
  const data = new Map<string, string>([['stasiunai.android.device:/p', 'tinydroid']]);
  await withDOM(async root => {
    const { platform, calls } = fixture();
    await platform.fs.mkdirp('/usr/local/bin');
    await platform.fs.writeText('/usr/local/bin/docker', '');
    const base = platform.proc.run;
    let running = false, allowed = false;
    platform.proc.run = async (cmd, args, options) => {
      const result = await base(cmd, args, options);
      const action = args.join(' ');
      if (action.startsWith('ps ')) result.stdout = running ? 'running' : '';
      if (action.startsWith('run -d')) { if (allowed) running = true; else result.code = 1; }
      if (action === 'devices -l' && running) result.stdout = 'List of devices attached\nlocalhost:18455 device';
      if (args[1] === 'localhost:18455' && action.endsWith('boot_completed')) result.stdout = '1';
      if (action.includes('pm list packages')) result.stdout = 'package:host.exp.exponent';
      return result;
    };
    const panel = createAndroidPanel({ getPlatform: () => platform, folder: () => '/p', project: () => '/p',
      chat: () => root, show: () => panel.onShow(), run() {}, toast() {}, draft: () => true, attach: async () => {} });
    root.append(panel.el);
    panel.render();
    try {
      await panel.openExpo(8081);
      expect(root.textContent).toContain('TinyDroid gagal dinyalakan');
      allowed = true;
      requireMatch(root, 'button', btn => btn.textContent === 'Coba lagi').dispatchEvent(new Event('click'));
      await waitFor(() => calls.some(action => action.startsWith('-s localhost:18455 shell am start')), true);
      await waitFor(() => Boolean(panel.el.querySelector('iframe')), true);
      expect(root.textContent).not.toContain('Coba lagi');
    } finally { panel.onHide(); }
  }, { localStorage: { getItem: (k: string) => data.get(k), setItem: (k: string, v: string) => data.set(k, v) } });
});

test('screenJpeg compresses via override while screenshot stays PNG, and logs deduplicate and bound output', async () => {
  const { platform } = fixture();
  const calls: Array<{ maxEdge: number; quality: number }> = [];
  const android = createAndroid(platform, {
    compressScreenshot: async (png, maxEdge, quality) => {
      calls.push({ maxEdge, quality });
      expect(png).toBe('iVBORw0KGgo=');
      return { data: '/9j/compressed', mimeType: 'image/jpeg' };
    },
  });
  await android.scan();
  expect(await android.screenJpeg('ABC')).toEqual({ data: '/9j/compressed', mimeType: 'image/jpeg' });
  expect(calls).toEqual([{ maxEdge: 1024, quality: 0.7 }]);
  expect((await android.screenshot('ABC')).type).toBe('image/png');

  expect(fitWithin(2000, 1000, 1024)).toEqual({ width: 1024, height: 512 });
  expect(fitWithin(1080, 2400, 1024)).toEqual({ width: 461, height: 1024 });
  expect(fitWithin(640, 480, 1024)).toEqual({ width: 640, height: 480 });

  const rawLogs = [
    '01-02 03:04:05.001 100 200 E App: crash token=abcdefghijk1234567890',
    '01-02 03:04:06.002 101 201 E App: other error',
    '01-02 03:04:07.003 102 202 E App: crash token=abcdefghijk1234567890',
    '01-02 03:04:08.004 103 203 E App: ' + 'x'.repeat(500),
  ].join('\n');
  const formatted = formatAndroidLogs(rawLogs);
  expect(formatted).not.toContain('abcdefghijk1234567890');
  expect(formatted).toContain('other error');
  expect(formatted).toContain('(2x)');
  expect(formatted.split('\n').every(line => line.length <= 305)).toBe(true);
});
