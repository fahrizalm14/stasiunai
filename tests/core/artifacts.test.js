import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, symlink, truncate, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { openArtifact } from '../../src/ui/artifact-preview.js';
import { inTemp } from '../temp.js';
import {
  checkedArtifactPath,
  extractStepArtifacts,
  getArtifactKind,
  getImageMime,
  isAllowedArtifactPath,
  isArtifactPath,
  listAntigravityArtifacts,
  MAX_IMAGE_BYTES,
  readArtifactText,
  readImageDataUrl,
  safeArtifactName,
  snapshotArtifactVersion,
  validateLocalPreviewUrl,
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
    for (const value of [0, -1, 0.5, Infinity, '../3']) expect(() => versionedFilename(value, 'a.html')).toThrow();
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
  });

  test('validates local preview URLs strictly to localhost or 127.0.0.1 with port', () => {
    expect(validateLocalPreviewUrl('http://localhost:3000')).toBe('http://localhost:3000');
    expect(validateLocalPreviewUrl('http://127.0.0.1:8080/app?x=1')).toBe('http://127.0.0.1:8080/app?x=1');
    expect(validateLocalPreviewUrl('https://localhost:3000')).toBeNull();
    expect(validateLocalPreviewUrl('http://localhost.evil.com:3000')).toBeNull();
    expect(validateLocalPreviewUrl('https://127.0.0.1:3000')).toBeNull();
    expect(validateLocalPreviewUrl('http://127.0.0.1@evil.com')).toBeNull();
    expect(validateLocalPreviewUrl('http://user@127.0.0.1:3000')).toBeNull();
    expect(validateLocalPreviewUrl('http://127.1:3000')).toBeNull();
    expect(validateLocalPreviewUrl('http://localhost:80')).toBe('http://localhost:80');
    expect(validateLocalPreviewUrl('http://example.com:3000')).toBeNull();
    expect(validateLocalPreviewUrl('http://localhost')).toBeNull();
    expect(validateLocalPreviewUrl('http://localhost:99999')).toBeNull();
    expect(validateLocalPreviewUrl('javascript:alert(1)')).toBeNull();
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

    const fakePlatform = {
      kind: 'fake',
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
    };
    const agyItems = await listAntigravityArtifacts(fakePlatform, { sessionId: 'abc-123', home: '/Users/dev' });
    expect(agyItems.map((i) => i.name)).toEqual(['walkthrough.md', 'diagram.png']);
  });

  test('snapshots text artifacts and skips copying binary artifacts', () => inTemp(async home => {
    const platform = createNodePlatform();
    const cwd = `${home}/project`;
    await mkdir(cwd);
    await writeFile(`${cwd}/demo.html`, '<h1>Halo</h1>');
    await writeFile(`${cwd}/img.png`, Buffer.from('iVBORw0KGgo=', 'base64'));
    const scope = { cwd, home };
    const text = { ...scope, conversationId: 'conv-1', filePath: `${cwd}/demo.html`, version: 2 };
    const textSnap = await snapshotArtifactVersion(platform, text);
    expect(textSnap.binary).toBe(false);
    expect(textSnap.snapshotPath).toBe(`${home}/.stasiunai/artifacts/conv-1/2-demo.html`);
    expect(await readFile(textSnap.snapshotPath, 'utf8')).toBe('<h1>Halo</h1>');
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
    const opened = [];
    const run = platform.proc.run;
    platform.app.openPath = async path => { opened.push(path); };
    platform.proc.run = async (cmd, args, opts) => {
      if (cmd === '/usr/bin/open') {
        opened.push(args);
        return { code: 0 };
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
