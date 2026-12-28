import { expect } from 'bun:test';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js';

/**
 * Members that the fake element has but the DOM types do not declare.
 * The fake element is passed where app code expects an `HTMLElement`, so the
 * test-side type is that element type plus these extras.
 */
export interface FakeElementExtras {
  children: TestElement[];
  attrs: Map<string, string>;
  parent?: TestElement | null;
  tag?: string;
  fragment?: boolean;
  nodeType?: number;
  _text: string;
  // Properties of specific elements (inputs, buttons, dialogs, frames); the fake has one class for all of them.
  value: string;
  open: boolean;
  disabled: boolean;
  checked: boolean;
  readOnly: boolean;
  type: string;
  name: string;
  placeholder: string;
  src: string;
  srcdoc: string;
  alt: string;
  href: string;
  // Fake queries return plain arrays of fake elements. Declared first so these overloads win over the DOM ones.
  querySelector(selector: string): TestElement | null;
  querySelectorAll(selector: string): TestElement[];
}

/** Element type used by tests: the fake's members plus a real `HTMLElement` type. */
export type TestElement = FakeElementExtras & HTMLElement;

interface FakeClassList {
  add(name: string): void;
  remove(name: string): void;
  toggle(name: string, force?: boolean): void;
}

interface FakeDocument extends EventTarget {
  activeElement: FakeElement | null;
  getElementById(id: string): FakeElement;
  createElement(tag: string): FakeElement;
  createElementNS(namespace: string, tag: string): FakeElement;
  createDocumentFragment(): FakeElement;
  documentElement: FakeElement;
}

// Minimal DOM surface for rendering and dispatching events in Bun.
class FakeElement extends EventTarget {
  children: FakeElement[] = [];
  className = '';
  classList: FakeClassList = {
    add: (name: string) => {
      const parts = this.className.split(/\s+/).filter(Boolean);
      if (!parts.includes(name)) parts.push(name);
      this.className = parts.join(' ');
    },
    remove: (name: string) => {
      this.className = this.className.split(/\s+/).filter(c => c && c !== name).join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const has = this.className.split(/\s+/).includes(name);
      const next = force !== undefined ? Boolean(force) : !has;
      if (next) this.classList.add(name);
      else this.classList.remove(name);
    },
  };
  dataset: Record<string, string | undefined> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  value = '';
  _text = '';
  tag?: string;
  parent?: FakeElement | null;
  fragment?: boolean;
  nodeType?: number;
  open?: boolean;
  shadowRoot?: FakeElement;
  scrollHeight = 0;
  hidden = false;

  get textContent(): string {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this._text;
  }
  set textContent(val: unknown) {
    this._text = String(val ?? '');
    for (const child of [...this.children]) child.remove();
  }

  append(...children: (FakeElement | string)[]): void {
    for (const child of children) {
      if (typeof child !== 'string' && child.fragment) this.append(...child.children);
      else if (typeof child === 'string') this.appendChild(Object.assign(new FakeElement(), { _text: child }));
      else this.appendChild(child);
    }
  }
  appendChild(child: FakeElement): void { this.insertBefore(child, null); }
  insertBefore(child: FakeElement, before: FakeElement | null): void {
    if (child.parent) child.remove();
    child.parent = this;
    const index = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(index, 0, child);
  }
  prepend(...children: FakeElement[]): void {
    const first = this.children[0] ?? null;
    for (const child of children) this.insertBefore(child, first);
  }
  replaceChildren(...children: (FakeElement | string)[]): void {
    for (const child of [...this.children]) child.remove();
    this.append(...children);
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
    const doc = fakeDocument();
    if (this.contains(doc.activeElement)) doc.activeElement = null;
  }
  contains(child: FakeElement | null | undefined): boolean {
    return child === this || this.children.some(el => el.contains(child));
  }
  get isConnected(): boolean { return Boolean(this.parent); }
  get parentElement() { return this.parent; }
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number } {
    return { left: 70, top: 18, right: 190, bottom: 50 };
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const name = selector.slice(1);
    const matches: FakeElement[] = [];
    for (const child of this.children) {
      if (selector.startsWith('.') ? child.className.split(/\s+/).includes(name) : child.tag === selector) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
  attachShadow(): FakeElement {
    const shadow = new FakeElement();
    this.shadowRoot = shadow;
    return shadow;
  }
  setAttribute(key: string, value: string): void { this.attrs.set(key, value); }
  getAttribute(key: string): string | null { return this.attrs.get(key) ?? null; }
  removeAttribute(key: string): void { this.attrs.delete(key); }
  toggleAttribute(key: string, force = !this.attrs.has(key)): boolean {
    if (force) this.setAttribute(key, '');
    else this.removeAttribute(key);
    return force;
  }
  getContext(type: string): { canvas: FakeElement } | null {
    return this.className === 'doc-pdf-canvas' && type === '2d' ? { canvas: this } : null;
  }
  focus(): void {
    const doc = fakeDocument();
    const previous = doc.activeElement;
    if (previous === this) return;
    doc.activeElement = this;
    previous?.dispatchEvent(new Event('blur'));
  }
  select(): void {}
  showModal(): void { this.open = true; }
  close(): void {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  }
}

/** The fake `document` global while `withDOM` runs. Typed here because the DOM lib types do not model the fake. */
function fakeDocument(): FakeDocument {
  return (globalThis as unknown as { document: FakeDocument }).document;
}

/** Views a fake element as the element type tests use. The fake only implements the members tests touch. */
function asTestElement(el: FakeElement): TestElement {
  return el as unknown as TestElement;
}

function stubLibrary(library: object, stubs: object = {}): () => void {
  const keys = Object.keys(stubs);
  const original = keys.map(key => [key, Object.getOwnPropertyDescriptor(library, key)] as const);
  Object.assign(library, stubs);
  return () => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(library, key, descriptor);
      else Reflect.deleteProperty(library, key);
    }
  };
}

export interface WithDOMOptions {
  purifier?: object;
  highlighter?: object;
  /** Extra globals to bind for the duration of the task (for example `window` or `requestAnimationFrame`). */
  [global: string]: unknown;
}

export async function withDOM(
  task: (root: TestElement) => unknown,
  { purifier, highlighter, ...overrides }: WithDOMOptions = {},
): Promise<void> {
  const root = new FakeElement();
  const doc: FakeDocument = Object.assign(new EventTarget(), {
    activeElement: null,
    getElementById: () => root,
    createElement: (tag: string) => Object.assign(new FakeElement(), { tag }),
    createElementNS: () => new FakeElement(),
    createDocumentFragment: () => Object.assign(new FakeElement(), { fragment: true, nodeType: 11 }),
    documentElement: new FakeElement(),
  });
  const bindings: Record<string, unknown> = {
    Node: FakeElement,
    document: doc,
    window: new EventTarget(),
    requestAnimationFrame: queueMicrotask,
    ...overrides,
  };
  const previous = Object.fromEntries(Object.keys(bindings).map(key => [
    key, Object.getOwnPropertyDescriptor(globalThis, key),
  ]));
  const restorePurifier = stubLibrary(DOMPurify, purifier);
  const restoreHighlighter = stubLibrary(hljs, highlighter);
  try {
    for (const [key, value] of Object.entries(bindings)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    await task(asTestElement(root));
  } finally {
    restoreHighlighter();
    restorePurifier();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

/**
 * Returns the first element matching `selector`, or throws a clear error when it is missing.
 * Use `root.querySelector` directly when a test expects `null`.
 */
export function requireElement<T extends Element = TestElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`Test element not found: ${selector}`);
  return el;
}

/** Returns the first item matching `predicate`, or throws a clear error naming the missing item. */
export function requireItem<T>(items: readonly T[], predicate: (item: T) => boolean, label: string): T {
  const item = items.find(predicate);
  if (item === undefined) throw new Error(`Test item not found: ${label}`);
  return item;
}

/** Returns the last item; throws a clear error instead of returning undefined for an empty list. */
export function requireLast<T>(items: readonly T[], label: string): T {
  const item = items.at(-1);
  if (item === undefined) throw new Error(`Test item not found: ${label}`);
  return item;
}

/** Returns the child elements as test elements; the fake DOM stores children in a plain array, so these are always FakeElements at runtime. */
export function childElements(el: Element): TestElement[] {
  return Array.from(el.children) as TestElement[];
}

/** Returns every element matching `selector`; pass the element type a test reads (for example `HTMLButtonElement`). */
export function requireAll<T extends Element = TestElement>(root: ParentNode, selector: string): T[] {
  return [...root.querySelectorAll<T>(selector)];
}

export function enter(el: EventTarget): void {
  el.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' }));
}

export async function waitFor<T>(read: () => T, expected: T): Promise<void> {
  // Longer than the app's storage retry delays (500 + 1500 ms) before the memory fallback.
  const deadline = Date.now() + 4_000;
  while (read() !== expected && Date.now() < deadline) await Bun.sleep(5);
  expect(read()).toBe(expected);
}

/** Finds the first element under `root` matching `selector` and `predicate`; throws when none matches. */
export function requireMatch<T extends Element = TestElement>(
  root: ParentNode,
  selector: string,
  predicate: (item: T) => boolean,
): T {
  return requireItem(requireAll<T>(root, selector), predicate, selector);
}
