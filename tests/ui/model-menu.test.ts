import { expect, test } from 'bun:test';
import { createBrandMarkSvg } from '../../src/ui/icon.js';
import { openModelMenu } from '../../src/ui/model-menu.js';
import { createPopover } from '../../src/ui/popover.js';
import { withDOM } from './dom-fixture.js';

function createSampleState(agyModels = []) {
  return {
    modelsByAgent: {
      claude: [
        { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high', 'max'] },
        { id: 'haiku', label: 'Haiku', efforts: [] },
      ],
      codex: [
        { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high'] },
      ],
      agy: agyModels,
    },
    loadingModels: { claude: false, codex: false, agy: agyModels.length === 0 },
    modelErrors: { claude: '', codex: '', agy: '' },
  };
}

function createSampleConv() {
  return {
    activeAgent: 'claude',
    activeModel: 'sonnet',
    activeEffort: 'medium',
  };
}

function dispatchKey(key, target = document) {
  target.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
}

test('model menu ignores initial pointerenter before pointer moves, and opens submenu on real hover, chevron click, or ArrowRight', () => withDOM(root => {
  window.innerWidth = 1024;
  window.innerHeight = 768;

  const anchor = document.createElement('button');
  root.append(anchor);
  const popover = createPopover(root);

  const menu = openModelMenu(popover, {
    anchor,
    state: createSampleState(),
    conv: createSampleConv(),
    onSelectModel: () => {},
  });
  expect(menu).not.toBeNull();

  const rows = root.querySelectorAll('.model-menu-item');
  const sonnetRow = rows.find((r) => r.dataset.model === 'sonnet');
  expect(sonnetRow).toBeDefined();

  // Synthetic pointerenter right after opening (without real pointer movement) must not open submenu.
  sonnetRow.dispatchEvent(new Event('pointerenter'));
  expect(root.querySelector('.popover-submenu')).toBeNull();

  // Real pointermove arms hover and opens submenu beside the row.
  popover.panel.getBoundingClientRect = () => ({ left: 400, top: 100, right: 700, bottom: 440 });
  sonnetRow.getBoundingClientRect = () => ({ left: 405, top: 180, right: 695, bottom: 214 });
  sonnetRow.dispatchEvent(new Event('pointermove'));
  const sub = root.querySelector('.popover-submenu');
  expect(sub).not.toBeNull();
  expect(sub.style.transformOrigin).toBe('left top');
  expect(sub.style.left).toBe('706px');
  expect(sub.style.top).toBe('180px');

  // If there is no room on the right, submenu opens to the left and stays inside the viewport.
  popover.close(false);
  openModelMenu(popover, {
    anchor,
    state: createSampleState(),
    conv: createSampleConv(),
    onSelectModel: () => {},
  });
  const rightRow = root.querySelectorAll('.model-menu-item').find((r) => r.dataset.model === 'sonnet');
  popover.panel.getBoundingClientRect = () => ({ left: 680, top: 100, right: 980, bottom: 440 });
  rightRow.getBoundingClientRect = () => ({ left: 685, top: 700, right: 975, bottom: 734 });

  // Clicking chevron opens submenu even before pointermove.
  const chev = rightRow.querySelector('.model-item-chevron');
  chev.dispatchEvent(new Event('click'));
  const leftSub = root.querySelector('.popover-submenu');
  expect(leftSub).not.toBeNull();
  expect(leftSub.style.transformOrigin).toBe('right top');
  expect(Number.parseInt(leftSub.style.left, 10)).toBeLessThan(680);
  expect(Number.parseInt(leftSub.style.top, 10)).toBeLessThanOrEqual(768 - 180 - 8);

  // ArrowLeft returns focus to row and closes submenu; ArrowRight reopens it.
  dispatchKey('ArrowLeft');
  expect(root.querySelector('.popover-submenu')).toBeNull();
  expect(document.activeElement).toBe(rightRow);

  dispatchKey('ArrowRight');
  expect(root.querySelector('.popover-submenu')).not.toBeNull();
}));

test('model menu refresh closes submenu and detached rows cannot open a submenu', () => withDOM(root => {
  const anchor = document.createElement('button');
  root.append(anchor);
  const popover = createPopover(root);
  const conv = createSampleConv();

  const menu = openModelMenu(popover, {
    anchor,
    state: createSampleState(),
    conv,
    onSelectModel: () => {},
  });

  const staleRow = root.querySelectorAll('.model-menu-item').find((r) => r.dataset.model === 'sonnet');
  const staleChev = staleRow.querySelector('.model-item-chevron');

  // Open submenu via real pointermove.
  staleRow.dispatchEvent(new Event('pointermove'));
  expect(root.querySelector('.popover-submenu')).not.toBeNull();

  // Re-render menu (e.g. Antigravity models finish loading) must close submenu and detach old rows.
  menu.refresh(
    createSampleState([{ id: 'gemini-4', label: 'Gemini 4', efforts: ['low', 'medium', 'high'] }]),
    conv,
  );
  expect(root.querySelector('.popover-submenu')).toBeNull();
  expect(staleRow.isConnected).toBe(false);

  // Detached row must never open a submenu on pointermove, pointerenter, or chevron click.
  staleRow.dispatchEvent(new Event('pointermove'));
  staleRow.dispatchEvent(new Event('pointerenter'));
  staleChev.dispatchEvent(new Event('click'));
  expect(root.querySelector('.popover-submenu')).toBeNull();

  // Newly rendered row must also ignore pointerenter until pointer moves again.
  const freshRow = root.querySelectorAll('.model-menu-item').find((r) => r.dataset.model === 'sonnet');
  expect(freshRow).not.toBe(staleRow);
  expect(freshRow.isConnected).toBe(true);
  freshRow.dispatchEvent(new Event('pointerenter'));
  expect(root.querySelector('.popover-submenu')).toBeNull();
}));

test('model menu reload refreshes every agent catalog, keeps the menu open and reports a stale list', () => withDOM(root => {
  const anchor = document.createElement('button');
  root.append(anchor);
  const popover = createPopover(root);
  const state = createSampleState([{ id: 'neon', label: 'Neon', efforts: [] }]);
  const conv = createSampleConv();
  const calls = [];
  const menu = openModelMenu(popover, {
    anchor, state, conv,
    onSelectModel: () => {},
    onRequestModels: (agent, options) => calls.push([agent, options]),
  });
  const reload = () => root.querySelector('.model-reload-item');

  reload().dispatchEvent(new Event('click'));
  expect(calls).toEqual(['claude', 'codex', 'agy'].map(agent => [agent, { refresh: true }]));
  expect(popover.isOpen(anchor)).toBe(true);

  state.loadingModels.claude = true;
  menu.refresh(state, conv);
  expect(reload().disabled).toBe(true);

  state.loadingModels.claude = false;
  state.modelErrors.claude = true;
  menu.refresh(state, conv);
  expect(reload().disabled).toBeFalsy();
  expect(root.querySelector('.is-error')).not.toBeNull();
  popover.close(false);
}));

test('createBrandMarkSvg follows theme tokens and gives each mark its own rail gradient', () => withDOM(() => {
  const first = createBrandMarkSvg(24);
  const second = createBrandMarkSvg(48);
  const attrs = (svg, name) => svg.children.map((child) => child.getAttribute(name)).filter(Boolean);
  expect(attrs(first, 'fill')).toContain('var(--brand-mark-tile)');
  expect(attrs(first, 'stroke')).toContain('var(--brand-mark-tie)');
  expect(attrs(first, 'fill')).not.toContain('var(--accent)');
  const rails = attrs(first, 'stroke').find((stroke) => stroke.startsWith('url(#'));
  expect(rails).toBeTruthy();
  expect(attrs(second, 'stroke')).not.toContain(rails);
}));
