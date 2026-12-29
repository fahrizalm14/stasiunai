// TinyDroid (https://github.com/zhinea/tinydroid) in Docker: a light Android 11 for Expo apps.
// Its ports are open to this computer only, and its daily statistics are switched off.
import type { Platform } from '../platform/contract.js';

const VERSION = '0.11.5';
const SHA256 = 'ea4dda0ab312f455ba64d6c276074c3736fa8a7643086c8d2b88c5ec30207730';
const NAME = 'stasiunai-tinydroid';
const IMAGE = `${NAME}:${VERSION}`;
const SCREEN_PORT = 18480;
// Outside 5555-5585, where adb would take it for one of its own emulators and list it twice.
const ADB_PORT = 18455;

export const TINYDROID_ID = 'tinydroid';
export const TINYDROID_SERIAL = `localhost:${ADB_PORT}`;
/** The page of TinyDroid itself. Its clicks and keys count as those of a person. */
export const TINYDROID_SCREEN = `http://localhost:${SCREEN_PORT}/`;

const DOCKERFILE = `FROM ubuntu:22.04
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends socat xz-utils ca-certificates curl >/dev/null \\
 && useradd -m td && mkdir /data && chown td /data
RUN curl -fsSL -o /tmp/td.tar.xz https://github.com/zhinea/tinydroid/releases/download/v${VERSION}/tinydroid-v${VERSION}-linux-x86_64.tar.xz \\
 && echo "${SHA256}  /tmp/td.tar.xz" | sha256sum -c - \\
 && mkdir /opt/td && tar -xJf /tmp/td.tar.xz -C /opt/td --strip-components=1 && rm /tmp/td.tar.xz && chown -R td /opt/td
USER td
WORKDIR /opt/td
VOLUME /data
CMD ["sh", "-c", "socat TCP-LISTEN:18080,fork,reuseaddr TCP:127.0.0.1:8080 & socat TCP-LISTEN:15555,fork,reuseaddr TCP:127.0.0.1:5555 & exec ./tinydroid --serve 8080 --net --adb --no-stats --data /data"]
`;

export type TinyDroidState = 'unavailable' | 'docker-off' | 'stopped' | 'running';

interface Waiting { attempts: number; delay: number }

export function createTinyDroid(platform: Platform, waiting: Waiting = { attempts: 60, delay: 2000 }) {
  const { fs, proc } = platform;
  let docker = '';

  async function run(args: string[], timeout = 8000, input?: string) {
    // Docker looks for its credential helper on PATH, which an app started from the Finder does not have.
    const env = { PATH: `${docker.slice(0, docker.lastIndexOf('/'))}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin` };
    return proc.run(docker, args, { timeout, env, ...(input === undefined ? {} : { input }) }).catch(() => null);
  }

  async function find() {
    if (docker) return true;
    const home = await fs.home();
    for (const path of ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', home + '/.docker/bin/docker',
      '/Applications/Docker.app/Contents/Resources/bin/docker']) {
      if (await fs.exists(path)) { docker = path; return true; }
    }
    return false;
  }

  async function status(): Promise<TinyDroidState> {
    if (!await find()) return 'unavailable';
    const result = await run(['ps', '--filter', `name=^/${NAME}$`, '--format', '{{.State}}']);
    if (!result || result.code !== 0) return 'docker-off';
    return result.stdout.trim() === 'running' ? 'running' : 'stopped';
  }

  async function until(check: () => Promise<boolean>) {
    for (let attempt = 0; attempt < waiting.attempts; attempt++) {
      if (await check()) return true;
      await new Promise(resolve => setTimeout(resolve, waiting.delay));
    }
    return false;
  }

  async function reason(fallback: string) {
    const result = await run(['logs', '--tail', '20', NAME]);
    const log = result ? result.stdout + result.stderr : '';
    if (/already running/i.test(log)) return 'TinyDroid lain sudah berjalan di komputer ini. Tutup dulu, lalu coba lagi.';
    return fallback;
  }

  /** Start Docker, the image and the container as needed. `adb` connects once the screen is up. */
  async function start(adb: (...args: string[]) => Promise<string>, progress: (text: string) => void) {
    let state = await status();
    if (state === 'unavailable') throw new Error('Docker tidak ditemukan. Pasang Docker Desktop, lalu coba lagi.');
    if (state === 'docker-off') {
      progress('Menyalakan Docker…');
      const opened = await proc.run('/usr/bin/open', ['-g', '-a', 'Docker'], { timeout: 10_000 }).catch(() => null);
      if (opened?.code !== 0 || !await until(async () => (state = await status()) !== 'docker-off')) {
        throw new Error('Docker belum siap. Buka Docker Desktop, lalu coba lagi.');
      }
    }
    if (state !== 'running') {
      if ((await run(['image', 'inspect', '--format', '{{.Id}}', IMAGE]))?.code !== 0) {
        progress('Mengunduh TinyDroid. Hanya sekali, sekitar 2 menit…');
        const built = await run(['build', '--platform', 'linux/amd64', '-t', IMAGE, '-'], 900_000, DOCKERFILE);
        if (built?.code !== 0) throw new Error('TinyDroid gagal diunduh. Periksa internet dan ruang disk Docker, lalu coba lagi.');
      }
      progress('Menyalakan TinyDroid…');
      // The container holds no data: apps and settings are in the volume.
      await run(['rm', '-f', NAME], 30_000);
      const started = await run(['run', '-d', '--name', NAME, '--init', '--platform', 'linux/amd64',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '3g',
        // TinyDroid needs this shared file to see whether another one runs on the computer.
        '-v', '/dev/full:/dev/full', '-v', `${NAME}:/data`,
        '-p', `127.0.0.1:${SCREEN_PORT}:18080`, '-p', `127.0.0.1:${ADB_PORT}:15555`, IMAGE], 60_000);
      if (started?.code !== 0) {
        const busy = /port is already allocated|address already in use/i.test(started?.stderr ?? '');
        throw new Error(busy ? `Port ${SCREEN_PORT} atau ${ADB_PORT} sedang dipakai aplikasi lain.` : 'TinyDroid gagal dinyalakan. Coba lagi.');
      }
    }
    progress('Menunggu Android siap…');
    let alive = true;
    const ready = await until(async () => {
      if (await status() !== 'running') { alive = false; return true; }
      await adb('connect', TINYDROID_SERIAL).catch(() => '');
      return await adb('-s', TINYDROID_SERIAL, 'shell', 'getprop', 'sys.boot_completed').catch(() => '') === '1';
    });
    if (!alive) throw new Error(await reason('TinyDroid berhenti sendiri. Coba lagi.'));
    if (!ready) throw new Error('TinyDroid terlalu lama menyala. Coba lagi.');
  }

  async function stop(adb: (...args: string[]) => Promise<string>) {
    if (!await find()) return;
    await adb('disconnect', TINYDROID_SERIAL).catch(() => '');
    const result = await run(['stop', '-t', '5', NAME], 30_000);
    if (result?.code !== 0) throw new Error('TinyDroid gagal dihentikan. Coba lagi.');
  }

  return { status, start, stop };
}
