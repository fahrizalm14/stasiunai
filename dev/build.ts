import { cp, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeMirrorCore, codeMirrorModeDeps, codeMirrorModePath } from '../src/ui/editor-assets.js';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
export const distRoot = join(projectRoot, 'dist');

const localAssets = {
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

/** @param {string} from @param {string} to */
async function copy(from, to) {
  await mkdir(dirname(to), { recursive: true });
  await cp(join(projectRoot, from), to);
}

/**
 * @param {string} outdir
 * @param {import('bun').BunPlugin[]} plugins
 */
async function writeBuild(outdir, plugins) {
  const result = await Bun.build({
    entrypoints: [join(projectRoot, 'index.html')],
    outdir,
    target: 'browser',
    splitting: true,
    minify: true,
    plugins,
  });
  if (!result.success) throw new AggregateError(result.logs, 'Build StasiunAI gagal.');

  const assets = Object.entries(localAssets).flatMap(([pkg, files]) => files.map(file => {
    const [source, target] = typeof file === 'string' ? [file, file] : file;
    return copy(`node_modules/${pkg}/${source}`, join(outdir, 'assets', pkg, target));
  }));
  const samples = 'docs/reference/cli-samples';
  const fixtures = await readdir(join(projectRoot, samples));
  const licenses = [
    ...Object.keys(localAssets), 'dompurify', 'marked', 'highlight.js', 'jszip', 'pdf-lib',
  ].map(async pkg => {
    const folder = `node_modules/${pkg}`;
    const names = await readdir(join(projectRoot, folder));
    await Promise.all(names.filter(name => /^license/i.test(name)).map(name =>
      copy(`${folder}/${name}`, join(outdir, 'licenses', pkg, name))));
  });
  await Promise.all([
    ...assets,
    ...licenses,
    copy('src/vendor/sheetjs/LICENSE', join(outdir, 'licenses/sheetjs/LICENSE')),
    ...fixtures.filter(name => /\.(?:jsonl|meta\.json)$/.test(name)).map(name =>
      copy(`${samples}/${name}`, join(outdir, samples, name))),
  ]);
}

/** @param {{outdir?: string, plugins?: import('bun').BunPlugin[]}} [options] */
export async function buildApp({ outdir = distRoot, plugins = [] } = {}) {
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
