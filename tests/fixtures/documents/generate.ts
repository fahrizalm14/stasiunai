// Regenerate the non-secret document fixtures: `bun tests/fixtures/documents/generate.js`.

import * as PDFLib from 'pdf-lib';
import { buildDocx, buildPptx, buildXlsx } from './ooxml-fixtures.js';

export const SAMPLE_CSV = 'nama,kota,catatan,jumlah\r\n'
  + 'Budi,Jakarta,"Suka kopi, teh",10\r\n'
  + '"Siti ""Ana""",Bandung,"Baris satu\nBaris dua",3\r\n'
  + 'Ändrë,Surabaya,,25\r\n'
  + 'Wayan,Denpasar,emoji 🎉,7\r\n';

export const SAMPLE_TSV = 'kode\tproduk\tharga\n'
  + 'A1\tKopi\t15000\n'
  + 'B2\t"Teh\tmanis"\t8000\n'
  + 'C3\tRoti, keju\t12000\n';

export async function buildXls() {
  const XLSX = await import('../../../src/vendor/sheetjs/xlsx.mjs');
  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.aoa_to_sheet([['Barang', 'Qty', 'Harga'], ['Pena', 2, 3000], ['Buku', 3, 12000]]);
  ws1.D1 = { t: 's', v: 'Subtotal' };
  ws1.D2 = { t: 'n', f: 'B2*C2', v: 6000 };
  ws1.D3 = { t: 'n', f: 'B3*C3', v: 36000 };
  ws1['!ref'] = 'A1:D3';
  const ws2 = XLSX.utils.aoa_to_sheet([['Total'], [{ t: 'n', f: 'Barang!D2+Barang!D3', v: 42000 }]]);
  XLSX.utils.book_append_sheet(wb, ws1, 'Barang');
  XLSX.utils.book_append_sheet(wb, ws2, 'Total');
  return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'biff8' }));
}

export async function buildPdf({ withText = true } = {}) {
  const doc = await PDFLib.PDFDocument.create();
  const font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i += 1) {
    const page = doc.addPage([420, 300]);
    page.drawRectangle({ x: 20, y: 20, width: 380, height: 260, borderColor: PDFLib.rgb(0.6, 0.6, 0.6), borderWidth: 1 });
    if (withText) {
      page.drawText(`Halaman ${i}`, { x: 40, y: 240, size: 20, font });
      page.drawText(i === 1 ? 'Dokumen contoh StasiunAI untuk pencarian teks.' : 'Kata kunci: anotasi', { x: 40, y: 200, size: 12, font });
    } else {
      page.drawCircle({ x: 210, y: 150, size: 60, color: PDFLib.rgb(0.2, 0.4, 0.8) });
    }
  }
  return doc.save();
}

if (import.meta.main) {
  const dir = new URL('./', import.meta.url).pathname;
  const files = {
    'sample.csv': SAMPLE_CSV,
    'sample.tsv': SAMPLE_TSV,
    'sample.xlsx': await buildXlsx(),
    'sample.xls': await buildXls(),
    'sample.docx': await buildDocx(),
    'sample.pptx': await buildPptx(),
    'sample.pdf': await buildPdf(),
    'sample-scan.pdf': await buildPdf({ withText: false }),
  };
  for (const [name, data] of Object.entries(files)) await Bun.write(`${dir}${name}`, data);
  console.log(`Wrote ${Object.keys(files).length} fixtures to ${dir}`);
}
