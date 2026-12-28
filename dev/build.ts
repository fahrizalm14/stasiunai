import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BunPlugin } from 'bun';
import { codeMirrorCore, codeMirrorModeDeps, codeMirrorModePath } from '../src/ui/editor-assets.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
export const distRoot = join(projectRoot, 'dist');

const localAssets = {
  '@fontsource/fira-code': ['files/fira-code-latin-400-normal.woff2', 'files/fira-code-latin-500-normal.woff2'],
  '@xterm/xterm': ['css/xterm.css', 'lib/xterm.js'],
  '@xterm/addon-fit': ['lib/addon-fit.js'],
  codemirror: [...codeMirrorCore, ...Object.keys(codeMirrorModeDeps).map(codeMirrorModePath)],
  katex: [['dist/katex.min.js', 'katex.min.js']],
  mermaid: [['dist/mermaid.min.js', 'mermaid.min.js']],
  'pdfjs-dist': [
    ['build/pdf.min.mjs', 'pdf.min.mjs'],
    ['build/pdf.worker.min.mjs', 'pdf.worker.min.mjs'],
  ],
};

const remotePwaFiles = ['remote.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];

async function copy(from: string, to: string) {
  await mkdir(dirname(to), { recursive: true });
  await cp(join(projectRoot, from), to);
}

async function writeBuild(outdir: string, plugins: BunPlugin[]) {
  const result = await Bun.build({
    entrypoints: ['index.html', 'session-host.html'].map(page => join(projectRoot, page)),
    outdir,
    target: 'browser',
    splitting: true,
    minify: true,
    plugins,
  });
  if (!result.success) throw new AggregateError(result.logs, 'Build StasiunAI gagal.');

  // The worker must keep a fixed name at the root, because its address sets its scope.
  const worker = await Bun.build({
    entrypoints: [join(projectRoot, 'src/pwa/remote-sw.ts')], outdir, target: 'browser', minify: true,
  });
  if (!worker.success) throw new AggregateError(worker.logs, 'Build service worker gagal.');

  const assets = Object.entries(localAssets).flatMap(([pkg, files]) => files.map(file => {
    const [source, target] = typeof file === 'string' ? [file, file] : file;
    return copy(`node_modules/${pkg}/${source}`, join(outdir, 'assets', pkg, target));
  }));
  const samples = 'docs/reference/cli-samples';
  const fixtures = await readdir(join(projectRoot, samples));
  const licenses = [
    ...Object.keys(localAssets), 'dompurify', 'marked', 'highlight.js', 'jszip', 'pdf-lib', 'uqr',
  ].map(async pkg => {
    const folder = `node_modules/${pkg}`;
    const names = await readdir(join(projectRoot, folder));
    await Promise.all(names.filter(name => /^license/i.test(name)).map(name =>
      copy(`${folder}/${name}`, join(outdir, 'licenses', pkg, name))));
  });
  await Promise.all([
    ...assets,
    ...licenses,
    ...remotePwaFiles.map(name => copy(`src/pwa/${name}`, join(outdir, name))),
    copy('src/vendor/sheetjs/LICENSE', join(outdir, 'licenses/sheetjs/LICENSE')),
    ...fixtures.filter(name => /\.(?:jsonl|meta\.json)$/.test(name)).map(name =>
      copy(`${samples}/${name}`, join(outdir, samples, name))),
  ]);
}

export async function buildApp({ outdir = distRoot, plugins = [] }: { outdir?: string; plugins?: BunPlugin[] } = {}) {
  const destination = resolve(outdir);
  const parent = dirname(destination);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, `.${basename(destination)}-build-`));
  try {
    await writeBuild(staging, plugins);
    // Replace only after a successful build so old hashed assets never enter the release.
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
    return destination;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(`Build StasiunAI: ${await buildApp()}`);
