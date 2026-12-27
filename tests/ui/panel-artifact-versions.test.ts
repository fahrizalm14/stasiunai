import { expect, test } from 'bun:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createNodePlatform } from '../../src/platform/node.js';
import { createArtifactsTab } from '../../src/ui/panel-artifacts.js';
import { inTemp } from '../temp.js';
import { requireAll, requireElement, waitFor, withDOM } from './dom-fixture.js';
import { conversationFixture } from './partial-fixtures.js';

test('only stored copies are offered, and picking an image version shows that copy', () => withDOM(root => inTemp(async dir => {
  const home = await realpath(dir);
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const cwd = `${home}/proj`;
  const snapshots = `${home}/.stasiunai/artifacts/chat-1`;
  await mkdir(cwd);
  await mkdir(snapshots, { recursive: true });
  const path = `${cwd}/logo.png`;
  const copy = `${snapshots}/a-2-logo.png`;
  // The preview checks the PNG signature before showing a file.
  const png = (marker: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, marker]);
  const dataUrl = (marker: number) => `data:image/png;base64,${png(marker).toString('base64')}`;
  await writeFile(path, png(2));
  await writeFile(copy, png(1));
  const row = { key: 'k', path, kind: 'image', projectId: null, projectRoot: '', digest: 'x' };
  const conv = conversationFixture({ id: 'chat-1', cwd, persisted: true, messages: [] });
  const host = document.createElement('div');
  root.append(host);
  const tab = createArtifactsTab(host, {
    getPlatform: () => platform,
    getWorkspace: () => ({
      capture: async () => {},
      list: async () => [{ ...row, version: 1, snapshotPath: null }, { ...row, version: 2, snapshotPath: copy }],
    }),
  });
  tab.setConversation(conv, { refreshNow: false });
  expect(await tab.openPath(path)).toBe(true);

  const select = requireElement<HTMLSelectElement>(host, '.artifact-version-select');
  expect(requireAll<HTMLOptionElement>(select, 'option').map(option => option.value)).toEqual(['latest', '2']);
  const source = () => host.querySelector<HTMLImageElement>('.artifact-image')?.src;
  await waitFor(() => source(), dataUrl(2));
  select.value = '2';
  select.dispatchEvent(new Event('change'));
  await waitFor(() => source(), dataUrl(1));
})));
