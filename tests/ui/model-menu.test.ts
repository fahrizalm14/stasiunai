import { expect, test } from 'bun:test';
import type { ModelInfo } from '../../src/ui/agents.js';
import { createBrandMarkSvg } from '../../src/ui/icon.js';
import { openModelMenu } from '../../src/ui/model-menu.js';
import { createPopover } from '../../src/ui/popover.js';
import type { AgentId, AppState, Conversation } from '../../src/ui/state.js';
import { childElements, requireAll, requireElement, withDOM } from './dom-fixture.js';
import { conversationFixture, partial } from './partial-fixtures.js';

function createSampleState(agyModels: ModelInfo[] = []): AppState {
  return partial<AppState>({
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
    modelErrors: { claude: false, codex: false, agy: false },
    missingClis: { claude: false, codex: false, agy: false },
  });
}

function createSampleConv(): Conversation {
  return conversationFixture({
    activeAgent: 'claude',
    activeModel: 'sonnet',
    activeEffort: 'medium',
  });
}

function dispatchKey(key: string, target: EventTarget = document) {
  target.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
}

const fakeRect = (left: number, top: number, right: number, bottom: number): DOMRect => (
  partial<DOMRect>({ left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top })
);

function requireSonnetRow(root: HTMLElement): HTMLElement {
  const row = requireAll(root, '.model-menu-item').find((r) => r.dataset.model === 'sonnet');
  if (!row) throw new Error('Expected sonnet model row');
  return row;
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

  const sonnetRow = requireSonnetRow(root);
  expect(sonnetRow).toBeDefined();

  // Synthetic pointerenter right after opening (without real pointer movement) must not open submenu.
  sonnetRow.dispatchEvent(new Event('pointerenter'));
  expect(root.querySelector('.popover-submenu')).toBeNull();

  // Real pointermove arms hover and opens submenu beside the row.
  popover.panel.getBoundingClientRect = () => fakeRect(400, 100, 700, 440);
  sonnetRow.getBoundingClientRect = () => fakeRect(405, 180, 695, 214);
  sonnetRow.dispatchEvent(new Event('pointermove'));
  const sub = requireElement(root, '.popover-submenu');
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
  const rightRow = requireSonnetRow(root);
  popover.panel.getBoundingClientRect = () => fakeRect(680, 100, 980, 440);
  rightRow.getBoundingClientRect = () => fakeRect(685, 700, 975, 734);

  // Clicking chevron opens submenu even before pointermove.
  const chev = requireElement(rightRow, '.model-item-chevron');
  chev.dispatchEvent(new Event('click'));
  const leftSub = requireElement(root, '.popover-submenu');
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
  if (!menu) throw new Error('Expected model menu');

  const staleRow = requireSonnetRow(root);
  const staleChev = requireElement(staleRow, '.model-item-chevron');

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
  const freshRow = requireSonnetRow(root);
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
  const calls: Array<[AgentId, { refresh?: boolean } | undefined]> = [];
  const menu = openModelMenu(popover, {
    anchor, state, conv,
    onSelectModel: () => {},
    onRequestModels: (agent, options) => calls.push([agent, options]),
  });
  if (!menu) throw new Error('Expected model menu');
  const reload = () => requireElement<HTMLButtonElement>(root, '.model-reload-item');

  reload().dispatchEvent(new Event('click'));
  expect(calls).toEqual((['claude', 'codex', 'agy'] as AgentId[]).map(agent => [agent, { refresh: true }]));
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
  const attrs = (svg: Element, name: string) => childElements(svg).map((child) => child.getAttribute(name)).filter((v): v is string => Boolean(v));
  expect(attrs(first, 'fill')).toContain('var(--brand-mark-tile)');
  expect(attrs(first, 'stroke')).toContain('var(--brand-mark-tie)');
  expect(attrs(first, 'fill')).not.toContain('var(--accent)');
  const rails = attrs(first, 'stroke').find((stroke) => stroke.startsWith('url(#'));
  expect(rails).toBeTruthy();
  expect(attrs(second, 'stroke')).not.toContain(rails);
}));

test('a CLI that is not installed shows Belum terpasang, its install commands, and Periksa lagi, which asks for a fresh check', () => withDOM(root => {
  window.innerWidth = 1024;
  window.innerHeight = 768;

  const anchor = document.createElement('button');
  root.append(anchor);
  const popover = createPopover(root);
  const state = createSampleState();
  state.modelsByAgent.claude = [];
  state.missingClis.claude = true;
  const requests: Array<[AgentId, { refresh?: boolean } | undefined]> = [];

  openModelMenu(popover, {
    anchor,
    state,
    conv: createSampleConv(),
    onSelectModel: () => {},
    onRequestModels: (agent, options) => { requests.push([agent, options]); },
  });

  expect(root.textContent).toContain('Belum terpasang');
  const commands = requireAll(root, '.popover-install-command').map(el => el.textContent);
  expect(commands).toContain('npm install -g @anthropic-ai/claude-code@latest');
  requireElement(root, '.popover-retry-item').dispatchEvent(new Event('click'));
  expect(requests.at(-1)).toEqual(['claude', { refresh: true }]);
}));
