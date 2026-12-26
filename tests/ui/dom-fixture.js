import { expect } from 'bun:test';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js';

/** @param {Element | null} el */
function setActiveElement(el) {
  Object.defineProperty(document, 'activeElement', { value: el, configurable: true, writable: true });
}

// Minimal DOM surface for rendering and dispatching events in Bun.
class Element extends EventTarget {
  children = [];
  className = '';
  classList = {
    add: name => {
      const parts = this.className.split(/\s+/).filter(Boolean);
      if (!parts.includes(name)) parts.push(name);
      this.className = parts.join(' ');
    },
    remove: name => {
      this.className = this.className.split(/\s+/).filter(c => c && c !== name).join(' ');
    },
    toggle: (name, force) => {
      const has = this.className.split(/\s+/).includes(name);
      const next = force !== undefined ? Boolean(force) : !has;
      if (next) this.classList.add(name);
      else this.classList.remove(name);
    },
  };
  dataset = {};
  style = {};
  attrs = new Map();
  value = '';
  _text = '';
  get textContent() {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this._text;
  }
  set textContent(val) {
    this._text = String(val ?? '');
    for (const child of [...this.children]) child.remove();
  }
  scrollHeight = 0;
  hidden = false;

  append(...children) {
    for (const child of children) {
      if (child.fragment) this.append(...child.children);
      else if (typeof child === 'string') this.appendChild(Object.assign(new Element(), { _text: child }));
      else this.appendChild(child);
    }
  }
  appendChild(child) { this.insertBefore(child, null); }
  insertBefore(child, before) {
    if (child.parent) child.remove();
    child.parent = this;
    const index = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(index, 0, child);
  }
  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    this.append(...children);
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter(child => child !== this);
    this.parent = null;
    if (this.contains(document.activeElement)) setActiveElement(null);
  }
  contains(child) { return child === this || this.children.some(el => el.contains(child)); }
  get isConnected() { return Boolean(this.parent); }
  getBoundingClientRect() { return { left: 70, top: 18, right: 190, bottom: 50 }; }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const name = selector.slice(1);
    const matches = [];
    for (const child of this.children) {
      if (selector.startsWith('.') ? child.className.split(/\s+/).includes(name) : child.tag === selector) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
  attachShadow() { return this.shadowRoot = new Element(); }
  setAttribute(key, value) { this.attrs.set(key, value); }
  getAttribute(key) { return this.attrs.get(key) ?? null; }
  removeAttribute(key) { this.attrs.delete(key); }
  getContext(type) { return this.className === 'doc-pdf-canvas' && type === '2d' ? { canvas: this } : null; }
  focus() {
    const previous = document.activeElement;
    if (previous === /** @type {unknown} */ (this)) return;
    setActiveElement(this);
    previous?.dispatchEvent(new Event('blur'));
  }
  select() {}
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event('close')); }
}

/**
 * @template {object} T
 * @param {T} library
 * @param {Record<string, unknown>} [stubs]
 */
function stubLibrary(library, stubs = {}) {
  /** @type {Array<[string, PropertyDescriptor | undefined]>} */
  const original = Object.keys(stubs).map(key => [key, Object.getOwnPropertyDescriptor(library, key)]);
  Object.assign(library, stubs);
  return () => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(library, key, descriptor);
      else delete /** @type {Record<string, unknown>} */ (library)[key];
    }
  };
}

/**
 * @param {(root: Element) => unknown} task
 * @param {{ purifier?: Record<string, unknown>, highlighter?: Record<string, unknown>, [key: string]: unknown }} [options]
 */
export async function withDOM(task, { purifier, highlighter, ...overrides } = {}) {
  const root = new Element();
  const bindings = {
    Node: Element,
    document: Object.assign(new EventTarget(), {
      getElementById: () => root,
      createElement: tag => Object.assign(new Element(), { tag }),
      createElementNS: () => new Element(),
      createDocumentFragment: () => Object.assign(new Element(), { fragment: true, nodeType: 11 }),
      documentElement: new Element(),
    }),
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
    await task(root);
  } finally {
    restoreHighlighter();
    restorePurifier();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

export function enter(el) {
  el.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' }));
}

export async function waitFor(read, expected) {
  // Longer than the app's storage retry delays (500 + 1500 ms) before the memory fallback.
  const deadline = Date.now() + 4_000;
  while (read() !== expected && Date.now() < deadline) await Bun.sleep(5);
  expect(read()).toBe(expected);
}

