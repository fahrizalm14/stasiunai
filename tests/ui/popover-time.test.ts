import { expect, test } from 'bun:test';
import { createPopover, positionFloatingPanel } from '../../src/ui/popover.js';
import { createSidebarResize, clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH } from '../../src/ui/sidebar-resize.js';
import { formatCwdLabel, formatRelativeTime } from '../../src/ui/time.js';
import { requireAll, withDOM, type TestElement } from './dom-fixture.js';

function dispatchKey(key: string, target: EventTarget = document): void {
  target.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
}

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return { left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top, toJSON: () => ({}) };
}

function testEl(tag: string): TestElement {
  return document.createElement(tag) as TestElement;
}

test('formatRelativeTime formats Indonesian relative durations accurately', () => {
  const now = 1_700_000_000_000;
  expect(formatRelativeTime(0, now)).toBe('');
  expect(formatRelativeTime(now - 10_000, now)).toBe('Baru saja');
  expect(formatRelativeTime(now - 9 * 60_000, now)).toBe('9 mnt');
  expect(formatRelativeTime(now - 3 * 3_600_000, now)).toBe('3 j');
  expect(formatRelativeTime(now - 2 * 86_400_000, now)).toBe('2 h');
  expect(formatRelativeTime(now - 4 * 30 * 86_400_000, now)).toBe('4 bln');
  expect(formatRelativeTime(now - 2 * 365 * 86_400_000, now)).toBe('2 thn');
});

test('formatCwdLabel extracts the last path segment cleanly', () => {
  expect(formatCwdLabel('')).toBe('~');
  expect(formatCwdLabel('~')).toBe('~');
  expect(formatCwdLabel('~/')).toBe('~');
  expect(formatCwdLabel('/')).toBe('/');
  expect(formatCwdLabel('~/Developer/stasiunai')).toBe('stasiunai');
  expect(formatCwdLabel('/Users/demo/project/')).toBe('project');
});

test('floating menu motion follows the anchor and resets on pointer placement', () => withDOM(() => {
  const panel = document.createElement('div');
  const anchor = document.createElement('button');
  anchor.getBoundingClientRect = () => rect(140, 280, 340, 310);
  positionFloatingPanel(panel, { anchor, align: 'right', preferAbove: true });
  expect(panel.style.transformOrigin).toBe('right bottom');
  positionFloatingPanel(panel, { anchor });
  expect(panel.style.transformOrigin).toBe('left top');
  anchor.getBoundingClientRect = () => rect(140, 710, 340, 740);
  positionFloatingPanel(panel, { anchor });
  expect(panel.style.transformOrigin).toBe('left bottom');
  positionFloatingPanel(panel, { x: 80, y: 120 });
  expect(panel.style.transformOrigin).toBe('left top');
}));

test('popover opens, handles keyboard navigation, Esc restores focus, and selection calls handler', () => withDOM(root => {
  const trigger = testEl('button');
  trigger.className = 'pill-trigger';
  root.append(trigger);
  trigger.focus();

  const popover = createPopover(root);
  const picked: string[] = [];

  const openSample = () => popover.openMenu({
    anchor: trigger,
    title: 'Pilihan',
    items: [
      { label: 'Pertama', role: 'menuitemradio', checked: true, onSelect: () => picked.push('first') },
      { label: 'Nonaktif', role: 'menuitemradio', disabled: true, onSelect: () => picked.push('disabled') },
      { label: 'Kedua', role: 'menuitemradio', checked: false, onSelect: () => picked.push('second') },
    ],
  });

  openSample();
  expect(popover.isOpen(trigger)).toBe(true);
  expect(trigger.attrs.get('aria-expanded')).toBe('true');

  const items = requireAll(root, '.popover-item');
  expect(items).toHaveLength(3);
  expect(items[0].attrs.get('role')).toBe('menuitemradio');
  expect(items[0].attrs.get('aria-checked')).toBe('true');
  expect(items[1].disabled).toBe(true);
  expect(document.activeElement).toBe(items[0]);

  // ArrowDown skips disabled item and moves to 'Kedua'
  Object.defineProperties(popover.panel, {
    scrollHeight: { value: 120 },
    clientHeight: { value: 60 },
  });
  let scrolledTo: ScrollIntoViewOptions | undefined;
  items[2].scrollIntoView = opts => { if (typeof opts === 'object') scrolledTo = opts; };
  dispatchKey('ArrowDown');
  expect(document.activeElement).toBe(items[2]);
  expect(scrolledTo).toEqual({ block: 'nearest' });

  // Escape closes and restores focus to trigger
  dispatchKey('Escape');
  expect(popover.isOpen()).toBe(false);
  expect(trigger.attrs.get('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);

  // Clicking outside closes
  openSample();
  expect(popover.isOpen()).toBe(true);
  document.dispatchEvent(new Event('pointerdown'));
  expect(popover.isOpen()).toBe(false);

  // Selecting an item closes popover and invokes onSelect
  openSample();
  root.querySelectorAll('.popover-item')[2].dispatchEvent(new Event('click'));
  expect(picked).toEqual(['second']);
  expect(popover.isOpen()).toBe(false);
  expect(document.activeElement).toBe(trigger);
}));

test('sidebar resize clamps width, supports keyboard arrows, double-click reset, and collapse toggle', () => withDOM(root => {
  expect(clampSidebarWidth(100, 1200)).toBe(220);
  expect(clampSidebarWidth(600, 1200)).toBe(480);
  expect(clampSidebarWidth(450, 800)).toBe(400);

  const shell = document.createElement('div');
  shell.className = 'app-shell';
  const toggleBtn = document.createElement('button') as unknown as TestElement & HTMLButtonElement;
  const topbarToggleBtn = document.createElement('button') as unknown as TestElement & HTMLButtonElement;
  root.append(shell, toggleBtn, topbarToggleBtn);

  const ctrl = createSidebarResize({ shell, toggleBtn, topbarToggleBtn });
  const resizer = ctrl.resizer as unknown as TestElement;
  for (const button of [toggleBtn, topbarToggleBtn]) {
    button.addEventListener('click', () => ctrl.toggleCollapsed());
  }
  expect(ctrl.getWidth()).toBe(DEFAULT_SIDEBAR_WIDTH);
  expect(resizer.attrs.get('role')).toBe('separator');
  expect(resizer.attrs.get('aria-orientation')).toBe('vertical');

  dispatchKey('ArrowRight', resizer);
  expect(ctrl.getWidth()).toBe(DEFAULT_SIDEBAR_WIDTH + 16);

  dispatchKey('ArrowLeft', resizer);
  expect(ctrl.getWidth()).toBe(DEFAULT_SIDEBAR_WIDTH);

  ctrl.setWidth(340);
  expect(ctrl.getWidth()).toBe(340);

  ctrl.resizer.dispatchEvent(new Event('dblclick'));
  expect(ctrl.getWidth()).toBe(DEFAULT_SIDEBAR_WIDTH);

  toggleBtn.dispatchEvent(new Event('click'));
  expect(ctrl.isCollapsed()).toBe(true);
  expect(shell.className).toContain('is-sidebar-collapsed');
  expect(toggleBtn.attrs.get('aria-expanded')).toBe('false');
  expect(topbarToggleBtn.attrs.get('aria-expanded')).toBe('false');
  expect(topbarToggleBtn.attrs.get('aria-label')).toBe('Tampilkan sidebar');

  topbarToggleBtn.dispatchEvent(new Event('click'));
  expect(ctrl.isCollapsed()).toBe(false);
  expect(toggleBtn.attrs.get('aria-expanded')).toBe('true');
  expect(topbarToggleBtn.attrs.get('aria-expanded')).toBe('true');
  expect(topbarToggleBtn.attrs.get('aria-label')).toBe('Sembunyikan sidebar');
}));
