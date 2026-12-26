// Build the macOS app and its .dmg for this Mac's architecture, then install it from the .dmg into a temporary
// folder and start it with a temporary home. The signature is ad hoc: the app is not notarized.
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import config from '../src-tauri/tauri.conf.json';

const root = join(import.meta.dir, '..');
const arch = process.arch === 'arm64' ? 'aarch64' : 'x64';
const bundles = join(root, 'src-tauri', 'target', 'release', 'bundle');
const dmg = join(bundles, 'dmg', `${config.productName}_${config.version}_${arch}.dmg`);

function read(...command: string[]) {
  const result = Bun.spawnSync(command, { cwd: root });
  if (result.exitCode !== 0) throw new Error(`${command.join(' ')}\n${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function equal(actual: string, expected: string, label: string) {
  if (actual !== expected) throw new Error(`${label}: ${actual}, expected ${expected}`);
}

await rm(bundles, { recursive: true, force: true });
// CI=true skips the Finder script that arranges the .dmg window; it would ask for control over Finder.
async function tauri(...args: string[]) {
  const command = Bun.spawn([join(root, 'node_modules', '.bin', 'tauri'), ...args], {
    cwd: root, env: { ...process.env, CI: 'true' }, stdout: 'inherit', stderr: 'inherit',
  });
  return await command.exited === 0;
}
if (!await tauri('build', '--bundles', 'app', '--', '--locked')) throw new Error('App build failed');
// macOS sometimes keeps the new disk image busy when hdiutil ejects it, so only this step is tried again.
for (let attempt = 1; !await tauri('bundle', '--bundles', 'dmg'); attempt += 1) {
  if (attempt === 3) throw new Error('The .dmg could not be built');
  await Bun.sleep(5_000);
}

const folder = await realpath(await mkdtemp(join(tmpdir(), 'stasiun-release-')));
const volume = join(folder, 'volume');
const home = join(folder, 'home');
const app = join(folder, `${config.productName}.app`);
await Promise.all([mkdir(volume), mkdir(home)]);
read('/usr/bin/hdiutil', 'attach', dmg, '-nobrowse', '-readonly', '-mountpoint', volume);
try {
  equal(read('/usr/bin/readlink', join(volume, 'Applications')), '/Applications', 'Applications link');
  read('/usr/bin/ditto', join(volume, `${config.productName}.app`), app);
} finally {
  read('/usr/bin/hdiutil', 'detach', volume);
}

read('/usr/bin/codesign', '--verify', '--deep', '--strict', app);
const plist = (key: string) => read('/usr/libexec/PlistBuddy', '-c', `Print :${key}`, join(app, 'Contents', 'Info.plist'));
const executable = join(app, 'Contents', 'MacOS', plist('CFBundleExecutable'));
equal(plist('CFBundleShortVersionString'), config.version, 'Version');
equal(plist('LSMinimumSystemVersion'), config.bundle.macOS.minimumSystemVersion, 'Minimum macOS');
equal(read('/usr/bin/lipo', '-archs', executable), arch === 'x64' ? 'x86_64' : 'arm64', 'Architecture');

read('/usr/bin/open', '-n', '--env', `HOME=${home}`, '--env', `STASIUN_TAURI_TEST_HOME=${home}`, app);
let pid = 0;
let ready = false;
try {
  // Only the page creates the tables, so this proves that the bundled UI runs and reaches the native commands.
  for (const deadline = Date.now() + 40_000; !ready && Date.now() < deadline; await Bun.sleep(250)) {
    pid ||= Number(await readFile(join(home, '.stasiunai', 'app-instance.lock'), 'utf8').catch(() => 0));
    const store = Bun.spawnSync(['/usr/bin/sqlite3', '-readonly', join(home, '.stasiunai', 'stasiunai.db'), 'SELECT count(*) FROM conversations;']);
    ready = store.stdout.toString().trim() === '0';
  }
  if (!ready || pid < 2) throw new Error('The installed app did not open its store');
  process.kill(pid, 0);
} finally {
  if (pid > 1) process.kill(pid, 'SIGKILL');
}
await rm(folder, { recursive: true, force: true });
console.log(`App checked: ${dmg} (${(Bun.file(dmg).size / 1024 / 1024).toFixed(1)} MB)`);
