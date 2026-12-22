import { expect, test } from 'bun:test';
import { withDOM } from './dom-fixture.js';
import { createBrowserTab } from '../../src/ui/panel-browser.js';

function setup(root) {
  const view = document.createElement('div');
  root.append(view);
  const tab = createBrowserTab(view, { getOwnHref: () => 'http://127.0.0.1:4100/' });
  const [back, forward, reload] = view.querySelectorAll('button');
  return { view, tab, back, forward, reload, src: () => view.querySelector('.browser-frame')?.src };
}
const click = button => button.dispatchEvent(new Event('click'));

test('back, forward and a new address follow normal browser history', () => withDOM(root => {
  const { tab, back, forward, src } = setup(root);
  expect([back.disabled, forward.disabled]).toEqual([true, true]);
  tab.open('3000');
  tab.open('example.com');
  click(back);
  expect(src()).toBe('http://localhost:3000/');
  click(forward);
  expect(src()).toBe('https://example.com/');
  click(back);
  tab.open('3001');
  expect([back.disabled, forward.disabled]).toEqual([false, true]);
}));

test('pages keep their origin but cannot navigate the app, and reload uses a new frame', () => withDOM(root => {
  const { view, tab, reload, src } = setup(root);
  tab.open('3000');
  const frame = view.querySelector('.browser-frame');
  const sandbox = frame.getAttribute('sandbox').split(' ');
  expect(sandbox).toContain('allow-same-origin');
  expect(sandbox.some(value => value.startsWith('allow-top-navigation'))).toBe(false);
  expect(frame.referrerPolicy).toBe('no-referrer');
  click(reload);
  expect(view.querySelector('.browser-frame')).not.toBe(frame);
  expect(src()).toBe('http://localhost:3000/');
}));

test('a refused address reports an error and keeps the current page', () => withDOM(root => {
  const { view, tab, src } = setup(root);
  tab.open('3000');
  expect(tab.open('4100')).toBe(false);
  expect(view.querySelector('.is-error').textContent).toContain('StasiunAI');
  expect(src()).toBe('http://localhost:3000/');
}));

test('the embedding hint and external link follow the current page', () => withDOM(root => {
  const { view, tab } = setup(root);
  const note = view.querySelector('.browser-note');
  expect(note.hidden).toBe(true);
  tab.open('example.com');
  expect(note.hidden).toBe(false);
  expect(view.querySelector('a').href).toBe('https://example.com/');
  tab.open('3000');
  expect(note.hidden).toBe(true);
}));

test('full screen keeps the loaded page, and Esc or hiding the tab returns to the panel', () => withDOM(root => {
  const { view, tab } = setup(root);
  tab.open('3000');
  const frame = view.querySelector('.browser-frame');
  const pane = view.querySelector('.browser-pane');
  const expand = view.querySelector('.browser-expand');
  click(expand);
  expect(expand.getAttribute('aria-label')).toBe('Kembali ke panel');
  expect(pane.getAttribute('role')).not.toBe('region');
  pane.dispatchEvent(new Event('cancel', { cancelable: true }));
  expect(expand.getAttribute('aria-label')).toBe('Layar penuh');
  click(expand);
  tab.onHide();
  expect(expand.getAttribute('aria-label')).toBe('Layar penuh');
  expect(pane.open).toBe(true);
  expect(view.querySelector('.browser-frame')).toBe(frame);
}));
