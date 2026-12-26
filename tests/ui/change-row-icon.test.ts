import { expect, test } from 'bun:test';
import { fillChangeButton } from '../../src/ui/panel-changes-view.js';
import { childElements, withDOM } from './dom-fixture.js';

test('changed files show the language logo between the status badge and the file name', () => withDOM(() => {
  const button = document.createElement('button');
  fillChangeButton(button, { path: 'src/app.ts', kind: 'modified' });
  const children = childElements(button);
  expect(children.length).toBe(3);
  expect(children[0].className).toContain('change-status');
  expect(children[1].dataset.lang).toBe('typescript');
  expect(children[2].className).toBe('change-file-text');
}));

test('changed files without a logo keep the neutral file glyph', () => withDOM(() => {
  const button = document.createElement('button');
  fillChangeButton(button, { path: 'assets/hero.png', kind: 'untracked' });
  expect(childElements(button)[1].className).toBe('file-type-icon is-generic');
}));
