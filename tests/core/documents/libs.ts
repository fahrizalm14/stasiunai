// Shared library injection for document tests (npm packages stand in for the CDN builds).
import JSZip from 'jszip';
import * as PDFLib from 'pdf-lib';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { createXmlCodec } from '../../../src/core/documents/xml.js';
import type { JSZipLike, XmlCodec } from '../../../src/core/documents/ooxml-package.js';
import type { PdfLibLike } from '../../../src/core/documents/pdf-annotations.js';

export const xml = createXmlCodec({ DOMParser, XMLSerializer });
// Structural *Like interfaces widen callback parameters beyond the npm library types.
export const ooxmlLibs: { JSZip: JSZipLike; xml: XmlCodec } = { JSZip: JSZip as unknown as JSZipLike, xml };
export const pdfLib: PdfLibLike = PDFLib as unknown as PdfLibLike;
export { JSZip, PDFLib };

export async function fixtureBytes(name: string): Promise<Uint8Array> {
  return new Uint8Array(await Bun.file(new URL(`../../fixtures/documents/${name}`, import.meta.url)).arrayBuffer());
}

export async function zipText(bytes: Uint8Array | ArrayBuffer, part: string): Promise<string | null> {
  const zip = await JSZip.loadAsync(bytes);
  return zip.file(part)?.async('string') ?? null;
}
