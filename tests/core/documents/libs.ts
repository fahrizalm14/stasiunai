// Shared library injection for document tests (npm packages stand in for the CDN builds).
import JSZip from 'jszip';
import * as PDFLib from 'pdf-lib';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { createXmlCodec } from '../../../src/core/documents/xml.js';

export const xml = createXmlCodec({ DOMParser, XMLSerializer });
export const ooxmlLibs = { JSZip, xml };
export { JSZip, PDFLib };

export async function fixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(new URL(`../../fixtures/documents/${name}`, import.meta.url)).arrayBuffer());
}

export async function zipText(bytes: Uint8Array | ArrayBuffer, part: string): Promise<string | null> {
  const zip = await JSZip.loadAsync(bytes);
  return zip.file(part)?.async('string') ?? null;
}
