// Installs the Expo Go that fits a project's Expo SDK on an emulator or TinyDroid, which has no Play Store.
import type { Platform } from '../platform/contract.js';
import { expoFolders } from './dev-server/detect.js';
import { field, str } from './untrusted.js';

const PACKAGE = 'host.exp.exponent';
const VERSIONS = 'https://api.expo.dev/v2/versions/latest';
const RELEASES = /^https:\/\/github\.com\/expo\/expo-go-releases\/releases\/download\/[\w./-]+\.apk$/;

type Adb = (args: string[], timeout?: number) => Promise<string>;

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** Major Expo SDK that is installed for the project, or 0. Workspaces keep it in a folder above the package. */
async function projectSdk(platform: Platform, folder: string) {
  const [first = folder] = await expoFolders(platform, folder).catch(() => []);
  for (let dir = first; dir; dir = dir.slice(0, dir.lastIndexOf('/'))) {
    const text = await platform.fs.readText(`${dir}/node_modules/expo/package.json`).catch(() => '');
    if (text) return parseInt(str(field(parse(text), 'version')), 10) || 0;
  }
  return 0;
}

/** Version of the Expo Go on the device, or '' when it has none. */
async function installedVersion(adb: Adb, serial: string) {
  const packages = await adb(['-s', serial, 'shell', 'pm', 'list', 'packages', PACKAGE]);
  if (!packages.split(/\r?\n/).includes('package:' + PACKAGE)) return '';
  const details = await adb(['-s', serial, 'shell', 'dumpsys', 'package', PACKAGE]).catch(() => '');
  return details.match(/^\s*versionName=([\w.-]+)/m)?.[1] ?? 'unknown';
}

/**
 * Expo Go opens one SDK only, so an older one is updated and keeps its data. A newer one is left to the user:
 * an older version cannot open projects with its data, and removing that data signs the user out.
 */
export async function ensureExpoGo(platform: Platform, adb: Adb, serial: string, folder: string, progress: (text: string) => void) {
  const [installed, sdk] = await Promise.all([installedVersion(adb, serial), projectSdk(platform, folder)]);
  // Since SDK 54 the version starts with the SDK. Without a version to compare, Expo Go itself explains a mismatch.
  if (installed && (!sdk || installed === 'unknown' || parseInt(installed, 10) === sdk)) return;
  if (parseInt(installed, 10) > sdk && sdk) {
    throw new Error(`Expo Go ${installed} di perangkat terlalu baru untuk SDK ${sdk}. Hapus Expo Go di perangkat (login dan data di dalamnya ikut hilang), lalu coba lagi untuk memasang versi yang cocok.`);
  }
  if (!sdk) throw new Error('Versi Expo proyek tidak terbaca. Pasang dependensi proyek, lalu coba lagi.');
  const curl = async (args: string[], timeout: number) => {
    const result = await platform.proc.run('/usr/bin/curl', ['-fsSL', '--proto', '=https', ...args], { timeout }).catch(() => null);
    if (result?.code !== 0 || result.truncated) throw new Error('Expo Go gagal diunduh. Periksa internet, lalu coba lagi.');
    return result.stdout;
  };
  progress(`Menyiapkan Expo Go untuk SDK ${sdk}…`);
  const url = str(field(field(field(field(parse(await curl([VERSIONS], 20_000)), 'data'), 'sdkVersions'), `${sdk}.0.0`), 'androidClientUrl'));
  if (!RELEASES.test(url)) throw new Error(`Expo Go untuk SDK ${sdk} tidak ditemukan.`);
  const file = url.slice(url.lastIndexOf('/') + 1);
  // Older versions, such as 2.32.20, only show in the file name which SDK they belong to.
  if (installed && file === `Expo-Go-${installed}.apk`) return;
  const dir = await platform.fs.home() + '/.stasiunai/expo-go';
  const apk = `${dir}/${file}`;
  if (!await platform.fs.exists(apk)) {
    progress(`Mengunduh Expo Go untuk SDK ${sdk}…`);
    await platform.fs.mkdirp(dir);
    // Renamed when complete, so an interrupted download is never installed.
    await curl(['-o', apk + '.part', url], 900_000);
    const moved = await platform.proc.run('/bin/mv', ['-f', apk + '.part', apk], { timeout: 10_000 }).catch(() => null);
    if (moved?.code !== 0) throw new Error('Expo Go gagal disimpan. Periksa ruang disk.');
  }
  progress(installed ? `Memperbarui Expo Go ${installed} ke versi SDK ${sdk}…` : 'Memasang Expo Go…');
  await adb(['-s', serial, 'install', '-r', apk], 300_000).catch(() => {
    throw new Error(installed
      ? `Expo Go ${installed} di perangkat tidak cocok dengan SDK ${sdk} dan gagal diperbarui. Hapus Expo Go di perangkat, lalu coba lagi.`
      : 'Expo Go gagal dipasang di perangkat. Coba lagi.');
  });
}
