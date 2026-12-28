import { expect, test } from 'bun:test';
import { createMessagesView } from '../../src/ui/messages.js';
import type { MessageNodeHandlers } from '../../src/ui/message-node.js';
import { createStepGroup } from '../../src/ui/step-group.js';
import { createScrollChase } from '../../src/ui/scroll-chase.js';
import { createScrollRoom } from '../../src/ui/scroll-follow.js';
import { shellCommand } from '../../src/ui/step-activity.js';
import { requireElement, withDOM, type TestElement } from './dom-fixture.js';
import { agentStep, conversationFixture, partial } from './partial-fixtures.js';

interface ObserverStub {
  run?: () => void;
}

interface FoldStub {
  open: boolean;
  dataset: { state: string };
  classList: { contains: (name: string) => boolean };
}

/** A chat whose content height is set by hand; `grow` acts as the layout observer. */
function chat(root: TestElement, observer: ObserverStub) {
  const view = createMessagesView(root, partial<MessageNodeHandlers>({}));
  view.render(conversationFixture({
    loaded: true,
    messages: [{ id: 'a', role: 'assistant', agent: 'claude', text: 'Halo', status: 'streaming' }],
  }));
  const scroller = requireElement(root, '.messages-scroll');
  Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true, writable: true });
  Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true, writable: true });
  scroller.scrollTop = 0;
  view.scrollToBottom(true);
  return {
    scroller,
    grow(height: number) { Object.defineProperty(scroller, 'scrollHeight', { value: height, configurable: true, writable: true }); observer.run?.(); },
    scrollTo(top: number) { scroller.scrollTop = top; scroller.dispatchEvent(new Event('scroll')); },
    click(fold: FoldStub) {
      const summary = { getAttribute: () => null, parentElement: fold };
      const event = new Event('click');
      Object.defineProperty(event, 'target', { value: { closest: () => summary } });
      scroller.dispatchEvent(event);
    },
  };
}
const fold = (className: string, state: string, open = false): FoldStub => ({
  open, dataset: { state }, classList: { contains: name => name === className },
});
function setup(): [ObserverStub, { ResizeObserver: new (run: () => void) => { observe(): void } }] {
  const observer: ObserverStub = {};
  return [observer, { ResizeObserver: class { constructor(run: () => void) { observer.run = run; } observe() {} } }];
}

test('opening the running Work Block keeps the chat following, even while it holds the focus', () => {
  const [observer, globals] = setup();
  return withDOM(root => {
    const view = chat(root, observer);
    const summary = document.createElement('summary');
    summary.closest = () => summary;
    view.scroller.append(summary);
    summary.focus();
    view.click(fold('work-block', 'running'));
    view.grow(1200);
    expect(view.scroller.scrollTop).toBe(1200);
    view.grow(1500);
    expect(view.scroller.scrollTop).toBe(1500);
  }, globals);
});

test('opening a step or an older block holds the view, and reaching the bottom again resumes following', async () => {
  for (const target of [fold('step-item', 'done'), fold('step-group', 'running'), fold('work-block', 'done')]) {
    const [observer, globals] = setup();
    await withDOM(root => {
      const view = chat(root, observer);
      view.scrollTo(600);
      view.click(target);
      view.grow(1100);
      view.grow(1300);
      expect(view.scroller.scrollTop).toBe(600);
      // Scrolling down to a bottom that has just moved a little further still counts.
      view.scrollTo(970);
      observer.run?.();
      expect(view.scroller.scrollTop).toBe(1300);
    }, globals);
  }
});

test('a reader above the bottom is left alone; scrolling back down resumes despite text still arriving', () => {
  const [observer, globals] = setup();
  return withDOM(root => {
    const view = chat(root, observer);
    view.scrollTo(200);
    view.grow(1200);
    expect(view.scroller.scrollTop).toBe(200);
    view.scrollTo(870);
    view.grow(1260);
    expect(view.scroller.scrollTop).toBe(1260);
    // A small move up is a choice to stop, not a miss.
    view.scrollTo(930);
    view.grow(1400);
    expect(view.scroller.scrollTop).toBe(930);
  }, globals);
});

test('selected text in the chat holds the view', () => {
  const [observer, globals] = setup();
  return withDOM(root => {
    const view = chat(root, observer);
    view.scrollTo(600);
    document.getSelection = () => ({ isCollapsed: false, anchorNode: view.scroller }) as unknown as Selection;
    view.grow(1000);
    expect(view.scroller.scrollTop).toBe(600);
  }, globals);
});

test('a tall running step list follows its newest row unless the reader scrolled up in it', () => withDOM(() => {
  const step = (id: string) => agentStep({ id, kind: 'command', title: id, detail: 'x', state: 'running', info: { op: 'command', command: id } });
  const group = createStepGroup({});
  group.update([step('a'), step('b')]);
  const list = requireElement(group.el, '.step-group-list');
  group.inline(true, true);
  Object.assign(list, { clientHeight: 100, scrollHeight: 200, scrollTop: 100 });
  group.update([step('a'), step('b'), step('c')]);
  expect(list.scrollTop).toBe(200);
  list.scrollTop = 20;
  group.update([step('a'), step('b'), step('c'), step('d')]);
  expect(list.scrollTop).toBe(20);
}));

test('the shell around a Codex command is left out of what the reader sees', () => {
  expect(shellCommand("/bin/zsh -lc 'cat a.js'")).toBe('cat a.js');
  expect(shellCommand('/bin/zsh -lc "rg \\"a b\\" src"')).toBe('rg "a b" src');
  expect(shellCommand('/bin/zsh -lc ls')).toBe('ls');
  expect(shellCommand('/bin/zsh -lc "cat a.js; terpotong')).toBe('cat a.js; terpotong');
  expect(shellCommand('bun test')).toBe('bun test');
});

/** Frames run by hand, 16 ms apart. */
function frames() {
  const queue = new Map<number, (time: number) => void>();
  let id = 0;
  let now = 0;
  return {
    globals: {
      matchMedia: () => ({ matches: true }),
      requestAnimationFrame: (run: (time: number) => void) => { queue.set(++id, run); return id; },
      cancelAnimationFrame: (key: number) => queue.delete(key),
    },
    tick(count = 1) {
      for (let i = 0; i < count; i += 1) {
        now += 16;
        const due = [...queue.values()];
        queue.clear();
        for (const run of due) run(now);
      }
    },
  };
}

test('new content is followed in one smooth movement, also when more arrives on the way', () => {
  const clock = frames();
  return withDOM(() => {
    const el = Object.assign(document.createElement('div'), { clientHeight: 300, scrollHeight: 900, scrollTop: 600 });
    const chase = createScrollChase(el);
    const steps: number[] = [];
    const run = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        const from = el.scrollTop;
        clock.tick();
        steps.push(el.scrollTop - from);
      }
    };
    el.scrollHeight = 960;
    chase.start();
    expect(el.scrollTop).toBe(600);
    run(6);
    el.scrollHeight = 1020;
    chase.start();
    run(60);
    expect(el.scrollTop).toBe(720);
    expect(chase.active()).toBe(false);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...steps)).toBeLessThan(12);
    // The speed never jumps between two frames.
    expect(Math.max(...steps.slice(1).map((step, i) => Math.abs(step - steps[i]!)))).toBeLessThan(4);
  }, clock.globals);
});

test('scrolling up stops the glide at once, scrolling down does not', () => {
  const clock = frames();
  const [observer, globals] = setup();
  return withDOM(root => {
    const view = chat(root, observer);
    const wheel = (deltaY: number) => view.scroller.dispatchEvent(Object.assign(new Event('wheel'), { deltaY }));
    // The first report only tells the pane's own size.
    view.grow(900);
    view.scrollTo(600);
    view.grow(1100);
    clock.tick(4);
    wheel(20);
    view.scrollTo(view.scroller.scrollTop + 5);
    clock.tick(80);
    expect(view.scroller.scrollTop).toBe(800);
    view.grow(1400);
    clock.tick(4);
    wheel(-20);
    view.scrollTo(view.scroller.scrollTop - 5);
    const held = view.scroller.scrollTop;
    clock.tick(40);
    view.grow(1600);
    clock.tick(40);
    expect(view.scroller.scrollTop).toBe(held);
  }, { ...clock.globals, ...globals });
});

test('a table or code block growing fast is followed closely and without a hard stop', () => {
  const clock = frames();
  return withDOM(() => {
    const el = Object.assign(document.createElement('div'), { clientHeight: 600, scrollHeight: 1600, scrollTop: 1000 });
    const chase = createScrollChase(el);
    let furthest = 0;
    // A 60 px row every three frames.
    for (let row = 0; row < 40; row += 1) {
      el.scrollHeight += 60;
      chase.start();
      clock.tick(3);
      furthest = Math.max(furthest, el.scrollHeight - 600 - el.scrollTop);
    }
    expect(furthest).toBeLessThan(110);
    const steps: number[] = [];
    while (chase.active() && steps.length < 100) {
      const from = el.scrollTop;
      clock.tick();
      steps.push(el.scrollTop - from);
    }
    expect(el.scrollTop).toBe(el.scrollHeight - 600);
    expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    expect(steps.at(-1)!).toBeLessThan(2);
  }, clock.globals);
});

test('a sideways swipe over a wide table and an elastic bounce keep the chat following', () => {
  const clock = frames();
  const [observer, globals] = setup();
  return withDOM(root => {
    const view = chat(root, observer);
    const wheel = (deltaX: number, deltaY: number) =>
      view.scroller.dispatchEvent(Object.assign(new Event('wheel'), { deltaX, deltaY }));
    view.grow(900);
    view.scrollTo(600);
    view.grow(1100);
    clock.tick(4);
    wheel(40, -2);
    clock.tick(80);
    expect(view.scroller.scrollTop).toBe(800);
    // Pulled 30 px past the bottom; the bounce back arrives after a new row has landed.
    view.scrollTo(830);
    view.grow(1200);
    view.scrollTo(815);
    clock.tick(80);
    expect(view.scroller.scrollTop).toBe(900);
    expect(requireElement(root, '.messages-jump').hidden).toBe(true);
    // A mostly vertical wheel up still wins.
    view.grow(1400);
    clock.tick(4);
    wheel(2, -20);
    view.scrollTo(view.scroller.scrollTop - 20);
    const held = view.scroller.scrollTop;
    view.grow(1500);
    clock.tick(40);
    expect(view.scroller.scrollTop).toBe(held);
  }, { ...clock.globals, ...globals });
});

test('text that folds away and grows back keeps the chat following, yet a scroll up still stops it', () => {
  const clock = frames();
  const [observer, globals] = setup();
  return withDOM(root => {
    const view = chat(root, observer);
    const size = (height: number) => Object.assign(view.scroller, { scrollHeight: height });
    view.grow(900);
    view.scrollTo(600);
    // The browser clamps the position, and more text lands before it reports the move.
    size(860);
    view.scroller.scrollTop = 560;
    size(980);
    view.scroller.dispatchEvent(new Event('scroll'));
    observer.run?.();
    clock.tick(80);
    expect(view.scroller.scrollTop).toBe(680);
    expect(requireElement(root, '.messages-jump').hidden).toBe(true);
    // Halfway through a glide, content above shrinks and the observer hears of it first.
    view.grow(1200);
    clock.tick(4);
    size(1150);
    view.scroller.scrollTop -= 50;
    observer.run?.();
    view.scroller.dispatchEvent(new Event('scroll'));
    clock.tick(80);
    expect(view.scroller.scrollTop).toBe(850);
    // The reader's wheel wins even though the size changes in the same moment.
    size(1300);
    view.scroller.dispatchEvent(Object.assign(new Event('wheel'), { deltaY: -40 }));
    view.scrollTo(800);
    observer.run?.();
    clock.tick(80);
    expect(view.scroller.scrollTop).toBe(800);
    expect(requireElement(root, '.messages-jump').hidden).toBe(false);
  }, { ...clock.globals, ...globals });
});

test('free room takes up a brief loss of height, is used by new text and stays small', () => withDOM(() => {
  const inner = document.createElement('div');
  let content = 500;
  const padding = () => parseFloat(inner.style.paddingBottom) || 0;
  Object.defineProperty(inner, 'offsetHeight', { get: () => content + padding() });
  const room = createScrollRoom(inner);
  room.keep(() => {
    content = 440;
    expect(inner.offsetHeight).toBeGreaterThanOrEqual(500);
  });
  expect(inner.offsetHeight).toBe(500);
  content = 480;
  room.settle();
  expect(padding()).toBe(20);
  content = 560;
  room.settle();
  expect(padding()).toBe(0);
  room.keep(() => { content = 100; });
  expect(padding()).toBe(96);
  room.release();
  expect(padding()).toBe(0);
}));
