import { expect, test } from 'bun:test';
import { createImageLightbox } from '../../src/ui/image-lightbox.js';
import { requireElement, withDOM } from './dom-fixture.js';

test('a chat image opens full size in the lightbox; the panel button hands it to the artifact panel', () => withDOM(root => {
  const opened: string[] = [];
  const lightbox = createImageLightbox(root, { onOpenPanel: path => opened.push(path) });
  const el = requireElement(root, 'dialog');

  lightbox.open('/p/docs/hero.png', 'data:image/png;base64,AAAA');
  expect(el.open).toBe(true);
  expect(requireElement(el, '.dialog-title').textContent).toBe('hero.png');
  expect(requireElement(el, '.image-lightbox-img').src).toBe('data:image/png;base64,AAAA');
  expect(opened).toEqual([]);

  requireElement(el, '.btn-secondary').dispatchEvent(new Event('click'));
  expect(el.open).toBe(false);
  expect(opened).toEqual(['/p/docs/hero.png']);
}));

test('the close button closes the lightbox without opening the panel', () => withDOM(root => {
  const opened: string[] = [];
  const lightbox = createImageLightbox(root, { onOpenPanel: path => opened.push(path) });
  const el = requireElement(root, 'dialog');

  lightbox.open('/p/docs/hero.png', 'data:image/png;base64,AAAA');
  requireElement(el, '.btn-primary').dispatchEvent(new Event('click'));
  expect(el.open).toBe(false);
  expect(opened).toEqual([]);
}));
