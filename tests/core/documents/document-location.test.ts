import { describe, expect, test } from 'bun:test';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { isChatOutputFolder, locateDocument, locateOutsideDocument } from '../../../src/core/documents/document-location.js';
import { createNodePlatform } from '../../../src/platform/node.js';
import { inTemp } from '../../temp.js';

async function setup(dir: string) {
  const home = await realpath(dir);
  const platform = createNodePlatform();
  platform.fs.home = async () => home;
  const output = `${home}/.stasiunai/artifacts/chat-1/output`;
  const other = `${home}/.stasiunai/artifacts/chat-2/output`;
  const cwd = `${home}/proj`;
  for (const folder of [output, other, cwd, `${home}/private`]) await mkdir(folder, { recursive: true });
  return { home, platform, output, other, cwd, scope: { cwd, conversationId: 'chat-1' } };
}

describe('core/documents/document-location', () => {
  test('finds the chat output folder and the working folder', () => inTemp(async dir => {
    const { platform, output, cwd, scope } = await setup(dir);
    await writeFile(`${output}/hasil.xlsx`, 'x');
    await writeFile(`${cwd}/data.csv`, 'x');
    expect(await locateDocument(platform, `${output}/hasil.xlsx`, scope)).toEqual({ cwd: output, relPath: 'hasil.xlsx' });
    expect(await locateDocument(platform, `${cwd}/data.csv`, scope)).toEqual({ cwd, relPath: 'data.csv' });
    // A chat without a project works in the home folder, which contains the output folder.
    expect(await locateDocument(platform, `${output}/hasil.xlsx`, { cwd: '~', conversationId: 'chat-1' }))
      .toEqual({ cwd: output, relPath: 'hasil.xlsx' });
  }));

  test('refuses other chats, unrelated folders, missing files, and links that leave the allowed folders', () => inTemp(async dir => {
    const { home, platform, output, other, scope } = await setup(dir);
    await writeFile(`${other}/a.xlsx`, 'x');
    await writeFile(`${home}/private/a.xlsx`, 'x');
    await symlink(`${home}/private/a.xlsx`, `${output}/link.xlsx`);
    for (const path of [`${other}/a.xlsx`, `${home}/private/a.xlsx`, `${output}/link.xlsx`, `${output}/hilang.xlsx`,
      `${output}/../../chat-2/output/a.xlsx`, 'hasil.xlsx', '']) {
      expect(await locateDocument(platform, path, scope)).toBeNull();
    }
  }));

  test('describes an outside document by its real folder', () => inTemp(async dir => {
    const { home, platform, output } = await setup(dir);
    await writeFile(`${home}/private/a.xlsx`, 'x');
    await writeFile(`${home}/private/a.txt`, 'x');
    await mkdir(`${home}/.env`);
    await writeFile(`${home}/.env/a.csv`, 'x');
    await symlink(`${home}/private/a.xlsx`, `${output}/link.xlsx`);
    const place = { cwd: `${home}/private`, relPath: 'a.xlsx' };
    expect(await locateOutsideDocument(platform, `${home}/private/a.xlsx`)).toEqual(place);
    expect(await locateOutsideDocument(platform, `${output}/link.xlsx`)).toEqual(place);
    for (const path of [`${home}/private/a.txt`, `${home}/.env/a.csv`, `${home}/private/hilang.xlsx`, 'a.xlsx']) {
      expect(await locateOutsideDocument(platform, path)).toBeNull();
    }
  }));

  test('recognizes output folders only', () => {
    expect(isChatOutputFolder('/Users/a/.stasiunai/artifacts/chat-1/output')).toBe(true);
    expect(isChatOutputFolder('/Users/a/.stasiunai/artifacts/chat-1')).toBe(false);
    expect(isChatOutputFolder('/Users/a/proj/output')).toBe(false);
  });
});
