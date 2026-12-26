import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { hideDuplicateImageCopies } from '../../src/core/artifact-copies.js';
import { collectConversationArtifacts } from '../../src/core/artifacts.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { withStoreDir } from '../store/fixture.js';

const copyRoots = ['/h/.codex/generated_images', '/h/.stasiunai/artifacts'];
const digests: Record<string, string> = {
  '/p/docs/hero.png': 'same',
  '/h/.codex/generated_images/t/exec-1.png': 'same',
  '/h/.stasiunai/artifacts/c/images/copy.png': 'same',
  '/h/.codex/generated_images/t/only.png': 'lone',
  '/h/.stasiunai/artifacts/c/images/broken.png': '',
};
const digestOf = async (path: string) => digests[path] ?? '';
const image = (path: string) => ({ path, kind: 'image' });

test('copies are hidden when the same bytes exist as a project file', async () => {
  const items = [image('/h/.stasiunai/artifacts/c/images/copy.png'), image('/h/.codex/generated_images/t/exec-1.png'), image('/p/docs/hero.png')];
  expect(await hideDuplicateImageCopies(items, { copyRoots, digestOf })).toEqual([image('/p/docs/hero.png')]);
});

test('one copy stays when no owned file has the same bytes', async () => {
  const items = [image('/h/.stasiunai/artifacts/c/images/copy.png'), image('/h/.codex/generated_images/t/exec-1.png')];
  expect(await hideDuplicateImageCopies(items, { copyRoots, digestOf })).toEqual([image('/h/.stasiunai/artifacts/c/images/copy.png')]);
});

test('unreadable copies and non-image items are never hidden', async () => {
  const items = [
    image('/h/.stasiunai/artifacts/c/images/broken.png'),
    { path: '/p/notes.md', kind: 'text' },
    image('/h/.codex/generated_images/t/only.png'),
  ];
  expect(await hideDuplicateImageCopies(items, { copyRoots, digestOf })).toEqual(items);
});

test('the panel lists one row for a generated image that exists as a project file, Codex source and snapshot', async () => {
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
  await withStoreDir(async dir => {
    const home = `${dir}/home`;
    const project = `${home}/project`;
    const snapshot = `${home}/.stasiunai/artifacts/conv-1/images/codex-x-exec-1.png`;
    const platform = createNodePlatform();
    platform.fs.home = async () => home;
    await mkdir(`${home}/.codex/generated_images/thr1`, { recursive: true });
    await mkdir(`${home}/.stasiunai/artifacts/conv-1/images`, { recursive: true });
    await mkdir(`${project}/docs/assets`, { recursive: true });
    await writeFile(`${home}/.codex/generated_images/thr1/exec-1.png`, png);
    await writeFile(snapshot, png);
    await writeFile(`${project}/docs/assets/hero.png`, png);
    const steps = [{ kind: 'file' as const, title: 'Gambar dihasilkan', detail: snapshot, state: 'done' as const, output: true }];
    const messages = [{ role: 'assistant', text: `Artefak: ${project}/docs/assets/hero.png`, steps }];
    const withProject = await collectConversationArtifacts(platform, { cwd: project, messages, sessions: { codex: 'thr1' } }, { projectRoot: project });
    expect(withProject.items.map(item => item.path)).toEqual([`${project}/docs/assets/hero.png`]);

    const withoutProject = await collectConversationArtifacts(platform, { cwd: project, messages: [{ role: 'assistant', text: '', steps }], sessions: { codex: 'thr1' } }, { projectRoot: project });
    expect(withoutProject.items.map(item => item.path)).toEqual([snapshot]);
  });
});
