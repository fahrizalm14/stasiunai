import { expect, test } from 'bun:test';
import { createImageLightbox } from '../../src/ui/image-lightbox.js';
import { withDOM } from './dom-fixture.js';

test('a chat image opens full size in the lightbox; the panel button hands it to the artifact panel', () => withDOM(root => {
  const opened = [];
  const lightbox = createImageLightbox(root, { onOpenPanel: path => opened.push(path) });
  const el = root.querySelector('dialog');

  lightbox.open('/p/docs/hero.png', 'data:image/png;base64,AAAA');
  expect(el.open).toBe(true);
  expect(el.querySelector('.dialog-title').textContent).toBe('hero.png');
  expect(el.querySelector('.image-lightbox-img').src).toBe('data:image/png;base64,AAAA');
  expect(opened).toEqual([]);

  el.querySelector('.btn-secondary').dispatchEvent(new Event('click'));
  expect(el.open).toBe(false);
  expect(opened).toEqual(['/p/docs/hero.png']);
}));

test('the close button closes the lightbox without opening the panel', () => withDOM(root => {
  const opened = [];
  const lightbox = createImageLightbox(root, { onOpenPanel: path => opened.push(path) });
  const el = root.querySelector('dialog');

  lightbox.open('/p/docs/hero.png', 'data:image/png;base64,AAAA');
  el.querySelector('.btn-primary').dispatchEvent(new Event('click'));
  expect(el.open).toBe(false);
  expect(opened).toEqual([]);
}));
