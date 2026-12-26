// OOXML zip package access: parsed parts with dirty tracking, relationships, media, and
// content types. Unchanged parts are written back with their original bytes.

import { NS, all, attr, kids, make, relsPathFor, resolvePartPath } from './xml.js';

import type { XmlCodec } from './xml.js';

export type { XmlCodec };

export interface Relationship {
  id: string;
  type: string;
  target: string;
  external: boolean;
  path: string;
}

export interface JSZipFileLike {
  dir?: boolean;
  async: {
    (type: 'string'): Promise<string>;
    (type: 'uint8array'): Promise<Uint8Array>;
  };
}

export interface JSZipInstanceLike {
  files: Record<string, JSZipFileLike>;
  file: {
    (name: string): JSZipFileLike | null;
    (name: string, data: string | Uint8Array): unknown;
  };
  remove: (name: string) => unknown;
  generateAsync: (options: { type: 'uint8array'; compression: string; compressionOptions: { level: number } }) => Promise<Uint8Array>;
}

export interface JSZipLike {
  loadAsync: (bytes: Uint8Array) => Promise<JSZipInstanceLike>;
}

export interface OoxmlPackage {
  xml: XmlCodec;
  has: (name: string) => boolean;
  names: () => string[];
  part: (name: string) => Promise<Document | null>;
  partSync: (name: string) => Document | null;
  rels: (name: string) => Promise<Relationship[]>;
  relById: (name: string, id: string) => Promise<Relationship | null>;
  relsOfType: (name: string, suffix: string) => Promise<Relationship[]>;
  bytesOf: (name: string) => Promise<Uint8Array | null>;
  setBytes: (name: string, data: Uint8Array) => void;
  removePart: (name: string) => void;
  touch: (name: string) => void;
  setPartText: (name: string, text: string) => void;
  serializePart: (name: string) => string;
  ensureDefaultContentType: (ext: string, contentType: string) => Promise<void>;
  save: () => Promise<Uint8Array>;
}

/** Open a package. JSZip is injected (local bundle in the app, npm package in tests). */
export async function openPackage(bytes: Uint8Array, { JSZip, xml }: { JSZip: JSZipLike; xml: XmlCodec }): Promise<OoxmlPackage> {
  let zip: JSZipInstanceLike;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new Error('File rusak atau bukan dokumen Office yang valid.');
  }
  const parts = new Map<string, Document>();
  const dirty = new Set<string>();

  const has = (name: string) => Boolean(zip.file(name));
  const names = () => Object.keys(zip.files).filter(name => !zip.files[name].dir);

  async function part(name: string): Promise<Document | null> {
    if (parts.has(name)) return parts.get(name) ?? null;
    const file = zip.file(name);
    if (!file) return null;
    const doc = xml.parse(await file.async('string'));
    parts.set(name, doc);
    return doc;
  }

  /** Relationships of a part (external targets are listed but never fetched). */
  async function rels(name: string): Promise<Relationship[]> {
    const doc = await part(relsPathFor(name));
    if (!doc) return [];
    return kids(doc.documentElement, NS.pkgRel, 'Relationship').map(el => {
      const external = attr(el, 'TargetMode') === 'External';
      const target = attr(el, 'Target') || '';
      return {
        id: attr(el, 'Id') || '',
        type: attr(el, 'Type') || '',
        target,
        external,
        path: external ? '' : resolvePartPath(name, target),
      };
    });
  }

  async function relById(name: string, id: string): Promise<Relationship | null> {
    return (await rels(name)).find(rel => rel.id === id) || null;
  }

  async function relsOfType(name: string, suffix: string): Promise<Relationship[]> {
    return (await rels(name)).filter(rel => rel.type.endsWith(`/${suffix}`));
  }

  async function bytesOf(name: string): Promise<Uint8Array | null> {
    const file = zip.file(name);
    return file ? file.async('uint8array') : null;
  }

  /** Replace a binary part (e.g. media) in place. */
  function setBytes(name: string, data: Uint8Array): void {
    parts.delete(name);
    dirty.delete(name);
    zip.file(name, data);
  }

  /** Delete a part from the package. */
  function removePart(name: string): void {
    parts.delete(name);
    dirty.delete(name);
    zip.remove(name);
  }

  /** Mark a parsed part changed so it is serialized on save. */
  function touch(name: string): void {
    if (!parts.has(name)) throw new Error(`Bagian ${name} belum dibaca.`);
    dirty.add(name);
  }

  /** Ensure [Content_Types].xml declares a default for an extension (without dot). */
  async function ensureDefaultContentType(ext: string, contentType: string): Promise<void> {
    const doc = await part('[Content_Types].xml');
    if (!doc) return;
    const exists = all(doc, NS.ct, 'Default').some(el => (attr(el, 'Extension') || '').toLowerCase() === ext.toLowerCase());
    if (exists) return;
    const el = make(doc, NS.ct, 'Default');
    el.setAttribute('Extension', ext);
    el.setAttribute('ContentType', contentType);
    doc.documentElement.insertBefore(el, doc.documentElement.firstChild);
    touch('[Content_Types].xml');
  }

  /** Serialize dirty parts and build the zip. */
  async function save(): Promise<Uint8Array> {
    for (const name of dirty) {
      const doc = parts.get(name);
      if (doc) zip.file(name, xml.serialize(doc));
    }
    dirty.clear();
    return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  }

  /** Re-read a part from the zip, dropping in-memory changes (used by snapshot undo). */
  function setPartText(name: string, text: string): void {
    parts.set(name, xml.parse(text));
    dirty.add(name);
  }

  return {
    xml,
    has,
    names,
    part,
    partSync: (name: string) => parts.get(name) ?? null,
    rels,
    relById,
    relsOfType,
    bytesOf,
    setBytes,
    removePart,
    touch,
    setPartText,
    serializePart: (name: string) => {
      const doc = parts.get(name);
      if (!doc) throw new Error(`Bagian ${name} belum dibaca.`);
      return xml.serialize(doc);
    },
    ensureDefaultContentType,
    save,
  };
}

/** Return true when the package carries a VBA project (macros are kept but never run). */
export function hasMacros(pkg: OoxmlPackage): boolean {
  return pkg.names().some(name => /vbaProject\.bin$/i.test(name));
}

const MIME_BY_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/** Image MIME type for a media part path, or '' when the browser cannot show it. */
export function mediaMime(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || '';
}

/** Build a data URL for an image part (images in the artifact frame must be data:/blob:). */
export function dataUrlFor(bytes: Uint8Array, mime: string): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${mime};base64,${btoa(binary)}`;
}

/** Detect an image MIME from magic bytes. */
export function sniffImageMime(b: Uint8Array): string {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  return '';
}

/** Replace an image part with new bytes of the same format (keeps rels and content types valid). */
export async function replaceMedia(pkg: OoxmlPackage, mediaPath: string, bytes: Uint8Array): Promise<Uint8Array | null> {
  const expected = mediaMime(mediaPath);
  const actual = sniffImageMime(bytes);
  if (!actual) throw new Error('Gambar pengganti harus berformat PNG, JPEG, GIF, atau WebP.');
  if (expected && actual !== expected && !(expected === 'image/jpeg' && actual === 'image/jpeg')) {
    const want = expected.split('/')[1].toUpperCase();
    throw new Error(`Gambar pengganti harus berformat ${want} agar sama dengan gambar asli.`);
  }
  const before = await pkg.bytesOf(mediaPath);
  pkg.setBytes(mediaPath, bytes);
  return before;
}
