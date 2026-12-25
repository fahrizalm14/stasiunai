// Bundle the UI, compile the Rust host, and assemble an ad-hoc signed .app without tauri-cli.
import { $ } from 'bun';
import { cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = `${here}dist`;
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const result = await Bun.build({
  entrypoints: [`${root}src/app.js`],
  outdir: dist,
  target: 'browser',
  plugins: [{
    name: 'prototype-startup',
    setup(build) {
      build.onResolve({ filter: /^\.\/startup\.js$/ }, args =>
        args.importer === `${root}src/app.js` ? { path: `${here}ui/startup.js` } : undefined);
    },
  }],
});
if (!result.success) throw new AggregateError(result.logs, 'Bundel gagal.');

await cp(`${root}styles`, `${dist}/styles`, { recursive: true });
// The vendor scripts stay classic scripts because the UI reads their globals (fixed in stage 2).
await cp(`${root}src/vendor`, `${dist}/src/vendor`, { recursive: true });
const html = (await Bun.file(`${root}index.html`).text())
  .replace(/^.*id="claude-artifacts-manifest".*\n/m, '')
  .replace('./src/app.js', './app.js');
await Bun.write(`${dist}/index.html`, html);

if (process.argv.includes('--ui-only')) process.exit();
await $`cargo build --release`.cwd(`${here}src-tauri`);

const app = `${here}build/StasiunAI.app`;
await rm(app, { recursive: true, force: true });
await mkdir(`${app}/Contents/MacOS`, { recursive: true });
await cp(`${here}src-tauri/target/release/stasiunai-gate`, `${app}/Contents/MacOS/stasiunai-gate`);
const resources = `${app}/Contents/Resources`;
const iconset = `${here}build/StasiunAI.iconset`;
const sourceIcon = `${here}src-tauri/icons/icon.png`;
await mkdir(resources, { recursive: true });
await mkdir(iconset, { recursive: true });
for (const size of [16, 32, 128, 256, 512]) {
  await $`/usr/bin/sips -z ${size} ${size} ${sourceIcon} --out ${iconset}/icon_${size}x${size}.png`.quiet();
  const retina = size * 2;
  await $`/usr/bin/sips -z ${retina} ${retina} ${sourceIcon} --out ${iconset}/icon_${size}x${size}@2x.png`.quiet();
}
await $`/usr/bin/iconutil -c icns ${iconset} -o ${resources}/StasiunAI.icns`;
await rm(iconset, { recursive: true });
await Bun.write(`${app}/Contents/Info.plist`, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>stasiunai-gate</string>
<key>CFBundleIdentifier</key><string>local.stasiunai.gate</string>
<key>CFBundleName</key><string>StasiunAI</string>
<key>CFBundleIconFile</key><string>StasiunAI.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.0.1</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`);
await $`/usr/bin/codesign --force --sign - ${app}`.quiet();
console.log(app);
