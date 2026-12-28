import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, symlink, truncate, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { openArtifact } from '../../src/ui/artifact-preview.js';
import { inTemp } from '../temp.js';
import { mockExecResult, mockPlatform, must } from '../platform/mock.js';
import {
  checkedArtifactPath,
  extractStepArtifacts,
  artifactTypeLabel,
  collectConversationArtifacts,
  getArtifactKind,
  getDeliveryKind,
  getImageMime,
  isAllowedArtifactPath,
  isArtifactPath,
  isTextArtifactKind,
  listAntigravityArtifacts,
  MAX_IMAGE_BYTES,
  readArtifactText,
  readImageDataUrl,
  safeArtifactName,
  snapshotArtifactVersion,
  versionedFilename,
} from '../../src/core/artifacts.js';

describe('core/artifacts extension detection & naming', () => {
  test('detects supported artifact extensions and rejects unsupported ones', () => {
    expect(getArtifactKind('index.html')).toBe('html');
    expect(getArtifactKind('PAGE.HTM')).toBe('html');
    expect(getArtifactKind('README.md')).toBe('markdown');
    expect(getArtifactKind('diagram.svg')).toBe('svg');
    expect(getArtifactKind('photo.png')).toBe('image');
    expect(getArtifactKind('photo.jpeg')).toBe('image');
    expect(getArtifactKind('anim.webp')).toBe('image');
    expect(getArtifactKind('report.pdf')).toBe('pdf');
    expect(getArtifactKind('script.js')).toBeNull();
    expect(isArtifactPath('src/app.js')).toBe(false);
    for (const name of ['data.json', 'app.js', 'k8s.yaml', 'fix.patch', 'Dockerfile', '.gitignore', 'README.md']) {
      expect(isTextArtifactKind(getDeliveryKind(`/p/${name}`))).toBe(true);
    }
    for (const name of ['src.zip', 'src.tar.gz', 'app.sqlite', 'app.jar']) expect(getDeliveryKind(`/p/${name}`)).toBe('binary');
    for (const name of ['auth.json', 'oauth_creds.json', '.env', '.env.json', 'server.pem', 'unknown.zzz']) {
      expect(getDeliveryKind(`/p/${name}`)).toBeNull();
    }
    expect(getDeliveryKind(`/s/${crypto.randomUUID()}-2-Dockerfile`)).toBe('text');
    expect([artifactTypeLabel('/p/a.json', 'text'), artifactTypeLabel('/p/a.zip', 'binary'), artifactTypeLabel('/p/a.md', 'markdown')])
      .toEqual(['JSON', 'ZIP', 'MARKDOWN']);
    expect(isArtifactPath('docs/plan.md')).toBe(true);
    expect(getImageMime('a.png')).toBe('image/png');
    expect(getImageMime('a.jpg')).toBe('image/jpeg');
    expect(getImageMime('a.svg')).toBeNull();
  });

  test('produces safe versioned filenames', () => {
    expect(safeArtifactName('/tmp/dir/my report (1).html')).toBe('my_report_1_.html');
    expect(safeArtifactName('...hidden.md')).toBe('hidden.md');
    expect(versionedFilename(1, '/proj/index.html')).toBe('1-index.html');
    expect(versionedFilename(3, 'docs/hasil akhir.md')).toBe('3-hasil_akhir.md');
    for (const value of [0, -1, 0.5, Infinity, '../3']) expect(() => versionedFilename(value as number, 'a.html')).toThrow();
  });
});

describe('core/artifacts path & URL restrictions', () => {
  const scope = { cwd: '/Users/dev/project', home: '/Users/dev' };

  test('allows paths inside cwd, antigravity brain, and stasiunai artifacts only', () => {
    expect(isAllowedArtifactPath('/Users/dev/project/out/index.html', scope)).toBe(true);
    expect(isAllowedArtifactPath('docs/notes.md', scope)).toBe(true);
    expect(isAllowedArtifactPath('/Users/dev/.gemini/antigravity/brain/sess-1/plan.md', scope)).toBe(true);
    expect(isAllowedArtifactPath('/Users/dev/.stasiunai/artifacts/c1/1-plan.md', scope)).toBe(true);

    expect(isAllowedArtifactPath('/etc/passwd', scope)).toBe(false);
    expect(isAllowedArtifactPath('/Users/dev/project/../secret.md', scope)).toBe(false);
    expect(isAllowedArtifactPath('/Users/dev/project-other/index.html', scope)).toBe(false);
    expect(isAllowedArtifactPath('/Users/dev/.gemini/antigravity/brain-copy/a.md', scope)).toBe(false);
    expect(isAllowedArtifactPath('/Users/dev/.stasiunai/artifacts-copy/a.md', scope)).toBe(false);
    expect(isAllowedArtifactPath('folder/../ok.html', scope)).toBe(true);
    expect(isAllowedArtifactPath('/Users/dev/.ssh/id_rsa.md', scope)).toBe(false);
    // A project folder outside the chat's cwd is an allowed root too.
    const projectScope = { ...scope, projectRoot: '/Users/dev/Developer/app' };
    expect(isAllowedArtifactPath('/Users/dev/Developer/app/out/report.html', projectScope)).toBe(true);
    expect(isAllowedArtifactPath('/Users/dev/Developer/app-other/report.html', projectScope)).toBe(false);
    expect(isAllowedArtifactPath('/Users/dev/Developer/app/out/report.html', scope)).toBe(false);
  });

});

describe('core/artifacts discovery, snapshotting, and image loading', () => {
  test('extracts allowed file steps and filters Antigravity brain top-level entries', async () => {
    const scope = { cwd: '/Users/dev/project', home: '/Users/dev' };
    const messages = [{
      role: 'assistant',
      steps: [
        { kind: 'file', title: 'Write', detail: JSON.stringify({ file_path: 'preview.html' }), state: 'done' },
        { kind: 'file', title: 'Write', detail: '/etc/evil.html', state: 'done' },
        { kind: 'file', title: 'Write', detail: 'src/index.js', state: 'done' },
      ],
    }];
    const stepItems = extractStepArtifacts(messages, scope);
    expect(stepItems).toEqual([{
      path: '/Users/dev/project/preview.html',
      name: 'preview.html',
      kind: 'html',
      source: 'step',
    }]);

    const fakePlatform = mockPlatform({
      fs: {
        async list() {
          return [
            { name: 'walkthrough.md', isFile: true, isDirectory: false, isSymbolicLink: false },
            { name: '.hidden.md', isFile: true, isDirectory: false, isSymbolicLink: false },
            { name: 'scratch', isFile: false, isDirectory: true, isSymbolicLink: false },
            { name: 'diagram.png', isFile: true, isDirectory: false, isSymbolicLink: false },
            { name: 'notes.txt', isFile: true, isDirectory: false, isSymbolicLink: false },
          ];
        },
      },
    });
    const agyItems = await listAntigravityArtifacts(fakePlatform, { sessionId: 'abc-123', home: '/Users/dev' });
    expect(agyItems.map((i) => i.name)).toEqual(['walkthrough.md', 'diagram.png']);
  });

  test('lists delivered code and archives without listing edited source files', () => inTemp(async dir => {
    const home = await realpath(dir);
    const platform = createNodePlatform();
    platform.fs.home = async () => home;
    const cwd = `${home}/project`;
    const output = `${home}/.stasiunai/artifacts/c1/output`;
    await mkdir(cwd);
    await mkdir(output, { recursive: true });
    for (const name of ['data.json', 'old.sql', 'src.zip']) await writeFile(`${output}/${name}`, '{}');
    await writeFile(`${cwd}/app.ts`, '');
    const { items } = await collectConversationArtifacts(platform, { id: 'c1', cwd, messages: [
      { role: 'assistant', status: 'done', steps: [{ kind: 'file', detail: `${cwd}/app.ts` }] },
      { role: 'assistant', status: 'done', managedArtifacts: true, text: `Artefak: ${output}/old.sql`,
        steps: ['data.json', 'src.zip'].map(name => ({ kind: 'file', output: true, detail: `${output}/${name}` })) },
    ] });
    expect(items.map(item => [item.name, item.kind])).toEqual([['data.json', 'text'], ['src.zip', 'binary'], ['old.sql', 'text']]);
  }));

  test('snapshots text artifacts and skips copying binary artifacts', () => inTemp(async home => {
    const platform = createNodePlatform();
    const cwd = `${home}/project`;
    await mkdir(cwd);
    await writeFile(`${cwd}/demo.html`, '<h1>Halo</h1>');
    await writeFile(`${cwd}/img.png`, Buffer.from('iVBORw0KGgo=', 'base64'));
    const scope = { cwd, home };
    const text = { ...scope, conversationId: 'conv-1', filePath: `${cwd}/demo.html`, version: 2 };
    const textSnap = must(await snapshotArtifactVersion(platform, text), 'text snapshot');
    const snapshotPath = must(textSnap.snapshotPath, 'snapshot path');
    expect(textSnap.binary).toBe(false);
    expect(snapshotPath.startsWith(`${home}/.stasiunai/artifacts/conv-1/`)).toBe(true);
    expect(snapshotPath.endsWith('-2-demo.html')).toBe(true);
    expect(await readFile(snapshotPath, 'utf8')).toBe('<h1>Halo</h1>');
    expect(await snapshotArtifactVersion(platform, { ...text, previousContent: '<h1>Halo</h1>' })).toBeNull();

    const binSnap = await snapshotArtifactVersion(platform, {
      ...scope, conversationId: 'conv-1', filePath: `${cwd}/img.png`, version: 1,
    });
    expect(binSnap).toEqual({ version: 1, snapshotPath: null, binary: true });
    expect(await readImageDataUrl(platform, `${cwd}/img.png`, scope)).toBe('data:image/png;base64,iVBORw0KGgo=');
  }));

  test('rejects files over 10 MB and SVG bytes even under a raster extension', () => inTemp(async home => {
    const platform = createNodePlatform();
    const scope = { cwd: home, home };
    const file = `${home}/image.png`;
    await writeFile(file, Buffer.from('iVBORw0KGgo=', 'base64'));
    await truncate(file, MAX_IMAGE_BYTES + 1);
    await expect(readImageDataUrl(platform, file, scope)).rejects.toThrow('10 MB');
    await truncate(file, MAX_IMAGE_BYTES);
    const url = await readImageDataUrl(platform, file, scope);
    expect(url.length).toBe('data:image/png;base64,'.length + 4 * Math.ceil(MAX_IMAGE_BYTES / 3));
    await writeFile(file, '<svg/>');
    await expect(readImageDataUrl(platform, file, scope)).rejects.toThrow('format gambar');
    await expect(readImageDataUrl(platform, `${home}/image.svg`, scope)).rejects.toThrow('Format gambar');
  }));

  test('blocks external symlinks before reading artifacts or calling open and Finder', () => inTemp(async home => {
    const platform = createNodePlatform();
    const cwd = `${home}/project`;
    await mkdir(cwd);
    await mkdir(`${cwd}-other`);
    await writeFile(`${cwd}-other/secret.pdf`, 'outside');
    await writeFile(`${cwd}/ok.md`, 'inside');
    await symlink(`${cwd}/ok.md`, `${cwd}/inside.md`);
    await symlink(`${cwd}-other/secret.pdf`, `${cwd}/linked.pdf`);
    await symlink(`${cwd}-other`, `${cwd}/linked-dir`);
    const scope = { cwd, home };
    expect(await readArtifactText(platform, `${cwd}/inside.md`, scope)).toBe('inside');
    const opened: Array<string | string[]> = [];
    const run = platform.proc.run;
    platform.app.openPath = async path => { opened.push(path); };
    platform.proc.run = async (cmd, args, opts) => {
      if (cmd === '/usr/bin/open') {
        opened.push(args);
        return mockExecResult({ code: 0 });
      }
      return run(cmd, args, opts);
    };
    for (const path of [`${cwd}/linked.pdf`, `${cwd}/linked-dir/secret.pdf`, `${cwd}-other/secret.pdf`]) {
      await expect(readArtifactText(platform, path, scope)).rejects.toThrow('di luar');
      await expect(openArtifact(platform, path, scope, false)).rejects.toThrow('di luar');
      await expect(openArtifact(platform, path, scope, true)).rejects.toThrow('di luar');
    }
    expect(opened).toEqual([]);
    const canonical = await checkedArtifactPath(platform, `${cwd}/inside.md`, scope);
    await openArtifact(platform, `${cwd}/inside.md`, scope, false);
    await openArtifact(platform, `${cwd}/inside.md`, scope, true);
    expect(opened).toEqual([canonical, ['-R', canonical]]);
  }));

  test('rejects a redirected Antigravity root and a redirected snapshot directory', () => inTemp(async home => {
    const platform = createNodePlatform();
    const cwd = `${home}/project`;
    const other = `${home}/outside`;
    await mkdir(cwd);
    await mkdir(`${home}/.gemini/antigravity`, { recursive: true });
    await mkdir(`${home}/.stasiunai`);
    await mkdir(`${other}/sess`, { recursive: true });
    await writeFile(`${other}/sess/secret.md`, 'outside');
    await writeFile(`${cwd}/readme.md`, 'inside');
    await symlink(other, `${home}/.gemini/antigravity/brain`);
    await symlink(other, `${home}/.stasiunai/artifacts`);
    expect(await listAntigravityArtifacts(platform, { home, sessionId: 'sess' })).toEqual([]);
    await expect(snapshotArtifactVersion(platform, {
      conversationId: 'sess', filePath: `${cwd}/readme.md`, version: 1, cwd, home,
    })).rejects.toThrow('Folder versi artifact tidak aman');
  }));
});

test('agent output folders are discovered at their real locations and checked against allowed roots', async () => {
  const { createFakePlatform } = await import('../../src/platform/fake.js');
  const { listSessionImages, collectConversationArtifacts, listAntigravityArtifacts } = await import('../../src/core/artifacts.js');
  const png = 'x';
  const platform = createFakePlatform({ home: '/home/u', files: {
    '/home/u/.codex/generated_images/thr1/exec-1.png': png,
    '/home/u/.codex/generated_images/thr1/notes.md': 'x',
    '/home/u/.gemini/antigravity-cli/brain/s1/kiosk.jpg': png,
    '/home/u/.gemini/antigravity-cli/brain/s1/plan.md': 'x',
    '/home/u/.gemini/antigravity-cli/brain/s1/.tempmediaStorage/media.png': png,
    '/home/u/.gemini/antigravity/brain/old/legacy.png': png,
  } });
  const home = '/home/u';
  expect((await listSessionImages(platform, { agent: 'codex', sessionId: 'thr1', home })).map(i => i.name)).toEqual(['exec-1.png']);
  expect((await listSessionImages(platform, { agent: 'agy', sessionId: 's1', home })).map(i => i.name)).toEqual(['kiosk.jpg']);
  expect((await listAntigravityArtifacts(platform, { sessionId: 's1', home })).map(i => i.name).sort()).toEqual(['kiosk.jpg', 'plan.md']);
  expect((await listAntigravityArtifacts(platform, { sessionId: 'old', home })).map(i => i.name)).toEqual(['legacy.png']);
  expect(await listSessionImages(platform, { agent: 'claude', sessionId: 'x', home })).toEqual([]);
  expect(await listSessionImages(platform, { agent: 'codex', sessionId: '../etc', home })).toEqual([]);
  const collected = await collectConversationArtifacts(platform, { cwd: '/home/u/p', messages: [], sessions: { codex: 'thr1', agy: 's1' } });
  expect(collected.items.map(i => `${i.source}:${i.name}`).sort()).toEqual(['antigravity:kiosk.jpg', 'antigravity:plan.md', 'codex:exec-1.png']);
});

test('generated images preserve earlier bytes when the same source is overwritten', async () => {
  const { trackGeneratedImages } = await import('../../src/core/generated-images.js');
  const { createNodePlatform } = await import('../../src/platform/node.js');
  const { withStoreDir } = await import('../store/fixture.js');
  const { mkdir, readFile, writeFile, symlink } = await import('node:fs/promises');
  await withStoreDir(async dir => {
    const home = `${dir}/home`;
    const platform = createNodePlatform();
    platform.fs.home = async () => home;
    const folder = `${home}/.codex/generated_images/thr1`;
    await mkdir(folder, { recursive: true });
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
    const source = `${folder}/exec-1.png`;
    const opts = { conversationId: 'conv-1', agent: 'codex', sessionId: 'thr1' };
    const first = await trackGeneratedImages(platform, opts);
    await writeFile(source, png);
    const [original] = await Array.fromAsync(first('thr1'));
    expect(original).toStartWith(`${home}/.stasiunai/artifacts/conv-1/images/codex-`);
    expect(new Uint8Array(await readFile(original))).toEqual(png);

    const next = await trackGeneratedImages(platform, opts);
    const updated = png.slice();
    updated[updated.length - 1] ^= 1;
    await writeFile(source, updated);
    await writeFile(`${folder}/oversized.png`, Buffer.alloc(10 * 1024 * 1024 + 1));
    await writeFile(`${dir}/outside.png`, png);
    await symlink(`${dir}/outside.png`, `${folder}/link.png`);
    const copies = await Array.fromAsync(next('thr1'));
    expect(copies).toHaveLength(1);
    expect(copies[0]).not.toBe(original);
    expect(new Uint8Array(await readFile(copies[0]))).toEqual(updated);
    expect(new Uint8Array(await readFile(original))).toEqual(png);
    const unchanged = await trackGeneratedImages(platform, opts);
    expect(await Array.fromAsync(unchanged('thr1'))).toEqual([]);
  });
});
