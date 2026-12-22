// Namespace-aware XML helpers for OOXML parts. The parser is injected so core code runs
// in the browser (DOMParser) and in Bun tests (@xmldom/xmldom) alike.

/**
 * @typedef {{ parse: (text: string) => Document, serialize: (doc: Document) => string }} XmlCodec
 */

export const NS = {
  main: 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  rel: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  pkgRel: 'http://schemas.openxmlformats.org/package/2006/relationships',
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  p: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  c: 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  xdr: 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing',
};

/**
 * Build a codec from DOMParser/XMLSerializer-compatible constructors.
 * @param {{ DOMParser: any, XMLSerializer: any }} impl
 * @returns {XmlCodec}
 */
export function createXmlCodec({ DOMParser, XMLSerializer }) {
  return {
    parse(text) {
      const doc = new DOMParser().parseFromString(String(text), 'application/xml');
      const err = doc.getElementsByTagName('parsererror')[0];
      if (err || !doc.documentElement) throw new Error('Bagian XML dokumen rusak.');
      return doc;
    },
    serialize(doc) {
      const out = new XMLSerializer().serializeToString(doc);
      return out.startsWith('<?xml') ? out : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${out}`;
    },
  };
}

/**
 * Direct element children with the given namespace and local name ('*' matches any).
 * @param {Element|Document|null|undefined} el
 * @param {string} ns
 * @param {string} local
 * @returns {Element[]}
 */
export function kids(el, ns, local) {
  const out = [];
  for (let node = el?.firstChild; node; node = node.nextSibling) {
    if (node.nodeType !== 1) continue;
    const elem = /** @type {Element} */ (node);
    if ((ns === '*' || elem.namespaceURI === ns) && (local === '*' || elem.localName === local)) out.push(elem);
  }
  return out;
}

/** @returns {Element|null} */
export function kid(el, ns, local) {
  return kids(el, ns, local)[0] ?? null;
}

/**
 * Descendants in document order.
 * @param {Element|Document|null|undefined} el
 * @param {string} ns
 * @param {string} local
 * @returns {Element[]}
 */
export function all(el, ns, local) {
  if (!el) return [];
  return Array.from(el.getElementsByTagNameNS(ns, local));
}

/** First descendant or null. */
export function find(el, ns, local) {
  return all(el, ns, local)[0] ?? null;
}

/**
 * Walk a path of [ns, local] pairs through direct children.
 * @param {Element|Document|null} el
 * @param {...[string, string]} steps
 * @returns {Element|null}
 */
export function path(el, ...steps) {
  let cur = el;
  for (const [ns, local] of steps) {
    cur = kid(cur, ns, local);
    if (!cur) return null;
  }
  return /** @type {Element|null} */ (cur);
}

/**
 * Namespaced attribute or plain attribute value.
 * @param {Element|null} el
 * @param {string} name e.g. 'val' or 'r:id'
 * @returns {string|null}
 */
export function attr(el, name) {
  if (!el) return null;
  if (name.startsWith('r:')) {
    const val = el.getAttributeNS(NS.rel, name.slice(2));
    if (val) return val;
  }
  if (name.startsWith('w:')) {
    const val = el.getAttributeNS(NS.w, name.slice(2));
    if (val) return val;
  }
  return el.hasAttribute(name) ? el.getAttribute(name) : null;
}

/**
 * Create a namespaced element using the document's existing prefix for that namespace.
 * @param {Document} doc
 * @param {string} ns
 * @param {string} local
 * @returns {Element}
 */
export function make(doc, ns, local) {
  const prefix = doc.documentElement.lookupPrefix(ns);
  return doc.createElementNS(ns, prefix ? `${prefix}:${local}` : local);
}

/** Remove every child node. */
export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** Remove an element from its parent. */
export function detach(el) {
  el?.parentNode?.removeChild(el);
}

/**
 * Resolve a relationship target relative to the part that owns the .rels file.
 * @param {string} partPath e.g. 'xl/worksheets/sheet1.xml'
 * @param {string} target e.g. '../drawings/drawing1.xml'
 * @returns {string}
 */
export function resolvePartPath(partPath, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = partPath.split('/').slice(0, -1);
  for (const seg of target.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

/** Path of the .rels part for a given part. */
export function relsPathFor(partPath) {
  const idx = partPath.lastIndexOf('/');
  return `${partPath.slice(0, idx + 1)}_rels/${partPath.slice(idx + 1)}.rels`;
}
