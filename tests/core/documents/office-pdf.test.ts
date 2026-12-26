import { describe, expect, test } from 'bun:test';
import { openDocx, type Block, type ParagraphView, type TableView } from '../../../src/core/documents/docx-model.js';
import { openPptx } from '../../../src/core/documents/pptx-model.js';
import { createAnnotationModel, inspectPdf, writeAnnotations, countAnnotations } from '../../../src/core/documents/pdf-annotations.js';
import { PNG_BLUE } from '../../fixtures/documents/ooxml-fixtures.js';
import { must } from '../../platform/mock.js';
import { fixtureBytes, ooxmlLibs, pdfLib, zipText, JSZip, PDFLib } from './libs.js';

const texts = (blocks: Block[]): string[] => blocks.flatMap(b => (
  b.kind === 'p' ? [b.text] : b.kind === 'table' ? b.rows.flatMap(r => r.cells.flatMap(c => texts(c))) : []
));
const asParagraph = (block: Block | undefined, label: string): ParagraphView => {
  const b = must(block, label);
  if (b.kind !== 'p') throw new Error(`Expected paragraph for ${label}, got ${b.kind}`);
  return b;
};
const asTable = (block: Block | undefined, label: string): TableView => {
  const b = must(block, label);
  if (b.kind !== 'table') throw new Error(`Expected table for ${label}, got ${b.kind}`);
  return b;
};

describe('docx model', () => {
  test('reads headings, runs, tables, images, and page size', async () => {
    const model = await openDocx(await fixtureBytes('sample.docx'), ooxmlLibs);
    const blocks = await model.blocks();
    expect(blocks[0]).toMatchObject({ kind: 'p', style: 'h1', text: 'Laporan Contoh', editable: true });
    expect(asParagraph(blocks[1], 'block 1').runs.map(r => r.bold)).toEqual([true, false]);
    expect(asParagraph(blocks[2], 'block 2').images[0]).toMatchObject({ widthPx: 100, heightPx: 100 });
    expect(asParagraph(blocks[2], 'block 2').images[0]?.src).toStartWith('data:image/png;base64,');
    expect(blocks[3]?.kind).toBe('table');
    expect(model.page.widthPx).toBe(794);
  });

  test('edit → undo → redo → save → reopen; untouched paragraphs and parts stay intact', async () => {
    const original = await fixtureBytes('sample.docx');
    const model = await openDocx(original, ooxmlLibs);
    let blocks = await model.blocks();
    model.setParagraphText(must(blocks[1], 'block 1').id, 'Paragraf diubah\nbaris kedua');
    blocks = await model.blocks();
    const inserted = model.insertParagraphAfter(must(blocks[1], 'block 1').id);
    model.setParagraphText(inserted, 'Disisipkan');
    blocks = await model.blocks();
    model.addTableRow(asTable(blocks.find(b => b.kind === 'table'), 'table').id);
    blocks = await model.blocks();
    model.setParagraphText(must(asTable(blocks.find(b => b.kind === 'table'), 'table').rows[2]?.cells[0]?.[0], 'cell').id, 'Beta');
    blocks = await model.blocks();
    const image = must(blocks.find((b): b is ParagraphView => b.kind === 'p' && b.images.length > 0)?.images[0], 'image');
    model.resizeImage(image.id, 1.5);
    await model.replaceImage(image.id, PNG_BLUE);
    model.history.undo();
    model.history.undo();
    expect(texts(await model.blocks())).toContain('Beta');
    model.history.redo();
    model.history.redo();
    const saved = await model.save();
    model.markSaved();
    expect(model.isDirty()).toBe(false);

    const reopened = await openDocx(saved, ooxmlLibs);
    const after = await reopened.blocks();
    expect(texts(after)).toEqual(['Laporan Contoh', 'Paragraf diubah\nbaris kedua', 'Disisipkan', '', 'Nama', 'Nilai', 'Alpha', '1', 'Beta', '', 'Paragraf penutup ✓']);
    expect(asParagraph(after[3], 'after 3').images[0]?.widthPx).toBe(150);
    const zip = await JSZip.loadAsync(saved);
    expect(await must(zip.file('word/media/image1.png'), 'image1.png').async('uint8array')).toEqual(PNG_BLUE);
    const docXml = await zipText(saved, 'word/document.xml');
    expect(docXml).toContain('<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Paragraf diubah</w:t><w:br/>');
    expect(docXml).toContain('<w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Laporan Contoh</w:t></w:r>');
    expect(docXml).toContain('<w:bookmarkStart w:id="0" w:name="akhir"/>');
    expect(await zipText(saved, '[Content_Types].xml')).toBe(await zipText(original, '[Content_Types].xml'));
  });

  test('locks paragraphs it cannot rewrite safely and rejects images of another format', async () => {
    const zip = await JSZip.loadAsync(await fixtureBytes('sample.docx'));
    const docXml = (await must(zip.file('word/document.xml'), 'document.xml').async('string'))
      .replace('<w:p><w:r><w:t>Paragraf penutup', '<w:p><w:hyperlink r:id="rIdX"><w:r><w:t>tautan</w:t></w:r></w:hyperlink><w:r><w:t>Paragraf penutup');
    zip.file('word/document.xml', docXml);
    const model = await openDocx(await zip.generateAsync({ type: 'uint8array' }), ooxmlLibs);
    const blocks = await model.blocks();
    const last = asParagraph(blocks.at(-1), 'last block');
    expect(last.editable).toBe(false);
    expect(last.lock).toMatch(/tautan/);
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
    await expect(model.replaceImage(must(asParagraph(blocks[2], 'block 2').images[0], 'image').id, jpeg)).rejects.toThrow(/PNG/);
    expect(model.isDirty()).toBe(false);
  });
});

describe('pptx model', () => {
  test('reads slides, inherits placeholder positions from the layout, edits text and images', async () => {
    const original = await fixtureBytes('sample.pptx');
    const model = await openPptx(original, ooxmlLibs);
    expect(model.slideCount).toBe(2);
    const s1 = await model.slide(0);
    const s2 = await model.slide(1);
    expect(s1.shapes.map(s => s.kind)).toEqual(['text', 'image']);
    expect(s2.shapes[0]).toMatchObject({ x: 457200, y: 1600200, w: 8229600 });
    expect(s2.shapes[0].paragraphs.map(p => [p.text, p.sizePt])).toEqual([['Poin satu', 28], ['Poin dua', 28]]);

    model.setParagraphText(0, s1.shapes[0].paragraphs[0].id, 'Judul Baru');
    await model.replaceImage(0, s1.shapes[1].id, PNG_BLUE);
    model.setParagraphText(1, (await model.slide(1)).shapes[0].paragraphs[1].id, 'Poin dua diubah');
    model.history.undo();
    expect((await model.slide(1)).shapes[0].paragraphs[1].text).toBe('Poin dua');
    model.history.redo();
    const saved = await model.save();
    const reopened = await openPptx(saved, ooxmlLibs);
    expect((await reopened.slide(0)).shapes[0].paragraphs[0].text).toBe('Judul Baru');
    expect((await reopened.slide(1)).shapes[0].paragraphs.map(p => p.text)).toEqual(['Poin satu', 'Poin dua diubah']);
    expect((await zipText(saved, 'ppt/slides/slide2.xml'))).toContain('<a:r><a:rPr lang="id-ID" sz="2800"/><a:t>Poin dua diubah</a:t></a:r>');
    for (const part of ['ppt/presentation.xml', 'ppt/slideLayouts/slideLayout1.xml', 'ppt/slides/_rels/slide1.xml.rels']) {
      expect(await zipText(saved, part)).toBe(await zipText(original, part));
    }
  });
});

describe('pdf annotations', () => {
  test('add → undo → redo → save → reopen writes real annotations', async () => {
    const original = await fixtureBytes('sample.pdf');
    expect(inspectPdf(original)).toEqual({ encrypted: false, signed: false, saveBlocked: null });
    const model = createAnnotationModel();
    model.add({ page: 0, type: 'box', rect: { x: 30, y: 230, w: 200, h: 40 }, color: [1, 0, 0], text: 'periksa' });
    model.add({ page: 1, type: 'note', rect: { x: 40, y: 100, w: 160, h: 60 }, color: [0.9, 0.6, 0], text: 'Catatan ✓ dengan Unicode' });
    model.add({ page: 1, type: 'highlight', rect: { x: 40, y: 195, w: 120, h: 16 }, color: [1, 0.85, 0], text: '' });
    model.history.undo();
    expect(model.list()).toHaveLength(2);
    model.history.redo();
    expect(model.isDirty()).toBe(true);
    const saved = await writeAnnotations(original, model.list(), { PDFLib: pdfLib });
    expect(await countAnnotations(saved, { PDFLib: pdfLib })).toEqual([1, 2]);
    const doc = await PDFLib.PDFDocument.load(saved);
    expect(doc.getPageCount()).toBe(2);
    model.clearAfterSave();
    expect(model.isDirty()).toBe(false);
  });

  test('blocks Save for encrypted or signed PDFs', async () => {
    const enc = new TextEncoder().encode('%PDF-1.7\ntrailer << /Encrypt 5 0 R >>');
    const signed = new TextEncoder().encode('%PDF-1.7\n<< /Type /Sig /ByteRange [0 1 2 3] >>');
    expect(inspectPdf(enc).saveBlocked).toMatch(/terenkripsi/);
    expect(inspectPdf(signed).saveBlocked).toMatch(/tanda tangan/);
    await expect(writeAnnotations(signed, [], { PDFLib: pdfLib })).rejects.toThrow(/tanda tangan/);
  });
});
