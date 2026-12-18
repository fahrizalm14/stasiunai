import { expect, test } from 'bun:test';
import { createFileIcon, languageForFile, officeLetterForFile } from '../../src/ui/language-icons.js';
import { LANGUAGE_ICONS } from '../../src/ui/language-icon-data.js';
import { withDOM } from './dom-fixture.js';

test('known extensions and file names map to a bundled language logo', () => {
  expect(languageForFile('docs/app.ts')).toBe('typescript');
  expect(languageForFile('/p/src/main.PY')).toBe('python');
  expect(languageForFile('/p/Dockerfile')).toBe('docker');
  expect(languageForFile('/p/.gitignore')).toBe('git');
  expect(languageForFile('/p/styles/site.scss')).toBe('sass');
  for (const slug of ['typescript', 'python', 'docker', 'git', 'sass']) expect(LANGUAGE_ICONS[slug]).toBeTruthy();
});

test('unknown, extensionless, and prototype-looking names get no logo', () => {
  expect(languageForFile('/p/hero.png')).toBe('');
  expect(languageForFile('/p/Makefile')).toBe('');
  expect(languageForFile('/p/notes.constructor')).toBe('');
  expect(languageForFile('/p/.bashrc')).toBe('');
  expect(languageForFile('')).toBe('');
});

test('a known language renders its logo; any other file gets the neutral glyph', () => withDOM(() => {
  const logo = createFileIcon('/p/src/main.ts');
  expect(logo.className).toBe('file-type-icon');
  expect(logo.dataset.lang).toBe('typescript');
  expect(logo.children[0].children.length).toBe(LANGUAGE_ICONS.typescript.paths.length);

  const generic = createFileIcon('/p/hero.png');
  expect(generic.className).toBe('file-type-icon is-generic');
  expect(generic.dataset.lang).toBeUndefined();
}));

test('black logos are drawn with currentColor so they stay visible in dark themes', () => withDOM(() => {
  expect(LANGUAGE_ICONS.rust.hex).toBe('000000');
  const logo = createFileIcon('/p/lib.rs');
  expect(logo.children[0].children[0].getAttribute('fill')).toBe('currentColor');
  const colored = createFileIcon('/p/main.ts');
  expect(colored.children[0].children[0].getAttribute('fill')).toBe(`#${LANGUAGE_ICONS.typescript.hex}`);
}));

test('Office documents get a neutral letter badge, never a vendor logo', () => withDOM(() => {
  expect(officeLetterForFile('/p/report.docx')).toBe('W');
  expect(officeLetterForFile('/p/budget.XLSX')).toBe('X');
  expect(officeLetterForFile('/p/deck.ppt')).toBe('P');
  expect(officeLetterForFile('/p/notes.txt')).toBe('');
  expect(languageForFile('/p/report.docx')).toBe('');

  const badge = createFileIcon('/p/budget.xlsx');
  expect(badge.className).toBe('file-type-icon is-office');
  expect(badge.dataset.lang).toBe('office');
  expect(badge.textContent).toBe('X');
  expect(badge.children.length).toBe(0);
}));
