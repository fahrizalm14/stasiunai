import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactTooLargeError } from '../../src/core/artifact-reader.js';
import { readRemoteArtifact } from '../../src/core/remote/artifact-transfer.js';
import { MAX_REMOTE_FILE_BYTES } from '../../src/core/remote/files.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { readRemoteAttachments } from '../../src/ui/remote-attachments.js';
import { createRemoteArtifactView } from '../../src/ui/remote-browser-artifact.js';
import { createRemoteComposer } from '../../src/ui/remote-browser-composer.js';
import { createRemoteBrowserModel } from '../../src/ui/remote-browser-model.js';
import { createRemoteBrowserUploads } from '../../src/ui/remote-browser-uploads.js';
import { createConversation, type ChatMessage } from '../../src/ui/state.js';
import { requireElement, requireMatch, withDOM, type TestElement } from '../ui/dom-fixture.js';

const encode = (text: string) => new TextEncoder().encode(text);
const fileId = (index: number) => index.toString(16).padStart(32, '0');
const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC'), char => char.charCodeAt(0));

test('previews only a registered artifact inside an allowed canonical folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stasiun-remote-artifacts-'));
  try {
    const project = join(dir, 'project');
    await mkdir(project);
    const scope = { home: dir, cwd: project, projectRoot: project };
    const platform = createNodePlatform();
    const messageFor = (path: string): ChatMessage => ({
      id: 'message', role: 'assistant', status: 'done', createdAt: 0, managedArtifacts: true,
      steps: [{ id: 'delivery', kind: 'file', title: 'File', detail: path, state: 'done', output: true }],
    });
    for (const [name, contents] of [
      ['note.txt', encode('Catatan')], ['note.md', encode('# Ringkasan')],
      ['page.html', encode('<p>Halo</p>')], ['photo.png', png],
    ] as const) {
      const path = join(project, name);
      await writeFile(path, contents);
      expect(await readRemoteArtifact(platform, messageFor(path), path, scope)).toEqual(contents);
    }
    const doc = join(project, 'file.pdf');
    await writeFile(doc, 'PDF');
    expect(await readRemoteArtifact(platform, messageFor(doc), doc, scope)).toBeNull();

    const outside = join(dir, 'outside.txt');
    await writeFile(outside, 'Di luar');
    await symlink(outside, join(project, 'escape.txt'));
    const credential = join(project, 'auth.json');
    await writeFile(credential, '{}');
    await symlink(credential, join(project, 'alias.txt'));
    for (const path of [outside, '../outside.txt', 'escape.txt', 'alias.txt', 'missing.txt', '.env', 'auth.json', 'oauth_creds.json']) {
      await expect(readRemoteArtifact(platform, messageFor(path), path, scope)).rejects.toThrow();
    }
    await expect(readRemoteArtifact(platform, messageFor(doc), 'note.txt', scope)).rejects.toThrow();
    const legacy = { ...messageFor(''), steps: [], managedArtifacts: false, text: `Artefak: ${join(project, 'note.txt')}` };
    expect(await readRemoteArtifact(platform, legacy, join(project, 'note.txt'), scope)).toEqual(encode('Catatan'));

    const large = join(project, 'large.txt');
    await writeFile(large, new Uint8Array(MAX_REMOTE_FILE_BYTES + 1));
    await expect(readRemoteArtifact(platform, messageFor(large), large, scope)).rejects.toBeInstanceOf(ArtifactTooLargeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('checks names, count, size and real content of attachments on the host', async () => {
  const file = (name: string, index = 1) => ({ name, id: fileId(index) });
  let reads = 0;
  const take = async (id: string) => { reads++; return id === fileId(1) ? png.buffer : encode('Catatan').buffer; };
  for (const input of [[file('../image.png')], [file('x.png'), file('x.txt')],
    Array.from({ length: 6 }, (_, index) => file(`catatan${index}.txt`, index))]) {
    expect(await readRemoteAttachments(input, take)).toBeNull();
  }
  expect(reads).toBe(0);
  const accepted = await readRemoteAttachments([file('Foto asli.png'), file('note.txt', 2)], take);
  expect(accepted?.map(({ name, kind, content }) => ({ name, kind, content }))).toEqual([
    { name: 'Foto asli.png', kind: 'image', content: '' }, { name: 'note.txt', kind: undefined, content: 'Catatan' },
  ]);
  expect(await readRemoteAttachments([file('fake.png', 2)], take)).toBeNull();
  expect(await readRemoteAttachments([file('fake.png')], async () => png.slice(0, 4).buffer)).toBeNull();
  expect(await readRemoteAttachments([file('fake.txt')], take)).toBeNull();
  expect(await readRemoteAttachments([file('large.txt')], async () => new ArrayBuffer(512 * 1024 + 1))).toBeNull();
  expect(await readRemoteAttachments([file('large.png')], async () => new ArrayBuffer(MAX_REMOTE_FILE_BYTES + 1))).toBeNull();
});

test('interrupted upload resumes without making a send payload, then command retry keeps its request ID', async () => {
  const first = new File(['Catatan satu'], 'satu.txt');
  const second = new File(['Catatan dua'], 'dua.txt');
  const draft = [first, second];
  const uploads = createRemoteBrowserUploads();
  const attempts: string[] = [];
  let interrupted = true;
  const upload = async (file: File) => {
    attempts.push(file.name);
    return interrupted && file === second ? null : fileId(attempts.length);
  };
  const prepare = (message = 'Baca ini') => uploads.prepare('chat-b', message, draft, upload, () => {});

  expect(await prepare()).toBeNull();
  interrupted = false;
  const staged = await prepare();
  expect(attempts).toEqual([first.name, second.name, second.name]);
  expect(staged?.attachmentIds.map(item => item.id)).toEqual([fileId(1), fileId(3)]);
  const retry = await prepare();
  expect(retry?.attachmentRequest).toBe(staged?.attachmentRequest);
  expect(retry?.attachmentIds.map(item => item.id)).toEqual([fileId(4), fileId(5)]);
  expect((await prepare('Baca dua file ini'))?.attachmentRequest).not.toBe(staged?.attachmentRequest);
});

test('phone artifact modal renders image, markdown, sandboxed html, text, unsupported note and cleans up on close', async () => {
  const sanitizeCalls: { html: string; config: Record<string, unknown> }[] = [];
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const fakeUrl = {
    createObjectURL: () => {
      const next = `blob:test-${createdUrls.length + 1}`;
      createdUrls.push(next);
      return next;
    },
    revokeObjectURL: (url: string) => { revokedUrls.push(url); },
  };
  await withDOM(async root => {
    const payloads = new Map<string, Blob>([
      ['/proj/foto.png', new Blob([png], { type: 'image/png' })],
      ['/proj/ringkasan.md', new Blob(['# Judul\n[klik](javascript:alert(1))'])],
      ['/proj/halaman.html', new Blob(['<h1>Halo</h1><script>alert(1)</script>'])],
      ['/proj/log.txt', new Blob(['<script>raw</script>'])],
    ]);
    let loads = 0;
    const view = createRemoteArtifactView(async (_conv, _msg, path) => {
      loads++;
      return payloads.get(path) ?? null;
    });
    root.append(view.el);
    const dialog = view.el as unknown as TestElement;
    const body = requireElement(dialog, '.remote-artifact-body');

    await view.open('c1', 'm1', '/proj/dokumen.pdf');
    expect(dialog.open).toBe(true);
    expect(body.textContent).toBe('Buka file ini di Mac.');
    expect(loads).toBe(0);
    requireMatch(dialog, 'button', el => el.textContent === 'Tutup').dispatchEvent(new Event('click'));
    expect(dialog.open).toBe(false);

    await view.open('c1', 'm1', '/proj/foto.png');
    const img = requireElement(body, 'img');
    expect(img.src).toBe('blob:test-1');
    expect(img.alt).toBe('foto.png');
    view.close();
    expect(dialog.open).toBe(false);
    expect(revokedUrls).toEqual(['blob:test-1']);

    await view.open('c1', 'm1', '/proj/ringkasan.md');
    expect(sanitizeCalls.at(-1)?.config.RETURN_DOM_FRAGMENT).toBe(true);
    expect(sanitizeCalls.at(-1)?.config.FORBID_ATTR).toEqual(['href', 'src', 'style']);
    expect(body.textContent).toContain('Judul');
    view.close();

    await view.open('c1', 'm1', '/proj/halaman.html');
    const frame = requireElement(body, 'iframe');
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.srcdoc).toContain("default-src 'none'");
    expect(body.textContent).toContain('Pratinjau HTML statis');
    view.close();

    await view.open('c1', 'm1', '/proj/log.txt');
    expect(requireElement(body, 'pre').textContent).toBe('<script>raw</script>');
    view.close();
  }, {
    URL: fakeUrl,
    purifier: {
      sanitize(html: string, config: Record<string, unknown> = {}) {
        sanitizeCalls.push({ html, config });
        if (config.RETURN_DOM_FRAGMENT) {
          const frag = document.createDocumentFragment();
          const p = document.createElement('p');
          p.textContent = html.replace(/<[^>]+>/g, '');
          frag.append(p);
          return frag;
        }
        return html.replace(/<script[\s\S]*?<\/script>/gi, '');
      },
    },
  });
});

test('phone composer hides attachments on older Mac, previews files, and retries failed uploads without losing text', async () => {
  const revoked: string[] = [];
  const fakeUrl = {
    createObjectURL: () => 'blob:preview-1',
    revokeObjectURL: (url: string) => { revoked.push(url); },
  };
  await withDOM(async root => {
    const { state } = createRemoteBrowserModel();
    const conv = createConversation({ id: 'c1', loaded: true });
    state.conversations = [conv];
    state.activeConversationId = conv.id;
    let shouldSucceed = false;
    const sent: { text: string; names: string[] }[] = [];
    const composer = createRemoteComposer(root, {
      onSelectModel: () => {},
      onSelectPermission: () => {},
      onRefreshQuota: () => {},
      onSelectProject: () => {},
      onSelectWorktree: () => {},
      onQueueAction: () => {},
      onStop: async () => true,
      onAnswerApproval: () => {},
      onAnswerQuestion: async () => true,
      onDismissQuestion: () => {},
      async onSend(_id, text, files, onProgress) {
        onProgress('Mengunggah lampiran 1/1…');
        sent.push({ text, names: files.map(file => file.name) });
        return shouldSucceed;
      },
    });
    root.append(composer.el);
    const render = (hasFileTransfers: boolean) => composer.render({
      state, conv, online: true, isDraft: false, isStarting: false,
      commit: null, hasPermissions: false, hasFileTransfers, quota: null,
    });

    render(false);
    const attachBtn = requireElement<HTMLButtonElement>(root, '.remote-attachment-button');
    expect(attachBtn.hidden).toBe(true);

    render(true);
    expect(attachBtn.hidden).toBe(false);
    const [generalInput] = root.querySelectorAll<HTMLInputElement>('input');
    let picked = false;
    Object.assign(generalInput!, { click: () => { picked = true; } });
    attachBtn.dispatchEvent(new Event('click'));
    requireMatch(root, 'button', el => el.textContent === 'Pilih foto atau file').dispatchEvent(new Event('click'));
    expect(picked).toBe(true);
    const photo = new File([png], 'foto.png', { type: 'image/png' });
    const note = new File(['isi'], 'catatan.txt', { type: 'text/plain' });
    Object.assign(generalInput!, { files: [photo, note] });
    generalInput!.dispatchEvent(new Event('change'));
    expect(root.querySelectorAll('.remote-attachment')).toHaveLength(2);
    expect(requireElement(root, '.remote-attachment-preview').src).toBe('blob:preview-1');

    requireMatch(root, 'button', el => el.getAttribute('aria-label') === 'Hapus foto.png').dispatchEvent(new Event('click'));
    expect(revoked).toEqual(['blob:preview-1']);
    expect(root.querySelectorAll('.remote-attachment')).toHaveLength(1);

    const textarea = requireElement<HTMLTextAreaElement>(root, '.composer-textarea');
    textarea.value = 'Tolong periksa';
    textarea.dispatchEvent(new Event('input'));
    requireElement(root, '.btn-send').dispatchEvent(new Event('click'));
    await Bun.sleep(0);
    expect(sent).toEqual([{ text: 'Tolong periksa', names: ['catatan.txt'] }]);
    expect(textarea.value).toBe('Tolong periksa');
    expect(requireElement(root, '.remote-attachment-status').textContent).toBe('Lampiran belum terkirim.');
    const retryBtn = requireMatch<HTMLButtonElement>(root, 'button', el => el.textContent === 'Coba lagi');
    expect(retryBtn.hidden).toBe(false);

    shouldSucceed = true;
    retryBtn.dispatchEvent(new Event('click'));
    await Bun.sleep(0);
    expect(sent).toHaveLength(2);
    expect(textarea.value).toBe('');
    expect(root.querySelectorAll('.remote-attachment')).toHaveLength(0);
  }, {
    URL: fakeUrl,
    window: Object.assign(new EventTarget(), {
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    }),
  });
});
