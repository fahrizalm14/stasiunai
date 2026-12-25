// RFC 4180-style CSV/TSV parsing and serialization that round-trips unchanged files byte-for-byte.

/**
 * @typedef {{
 *   rows: string[][],
 *   quoted: boolean[][],
 *   delimiter: string,
 *   lineEnding: '\n'|'\r\n'|'\r',
 *   bom: boolean,
 *   trailingNewline: boolean,
 *   literal?: boolean,
 * }} DelimitedDoc
 */

/**
 * Pick the delimiter: TSV is always tab; CSV uses ';' only when the first record has more
 * unquoted semicolons than commas (common in locales with decimal commas).
 * @param {string} text
 * @param {'csv'|'tsv'} kind
 * @returns {string}
 */
export function detectDelimiter(text, kind) {
  if (kind === 'tsv') return '\t';
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === '\n' || ch === '\r')) break;
    else if (!inQuotes && ch === ',') commas += 1;
    else if (!inQuotes && ch === ';') semis += 1;
  }
  return semis > commas ? ';' : ',';
}

function detectLineEnding(text) {
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === '\r') return text[i + 1] === '\n' ? '\r\n' : '\r';
    else if (!inQuotes && ch === '\n') return '\n';
  }
  return '\n';
}

/**
 * Parse delimited text. Quoted fields may contain delimiters, quotes ("") and newlines.
 * With quotes=false (literal TSV) quote characters are ordinary text.
 * @param {string} input
 * @param {{ kind?: 'csv'|'tsv', delimiter?: string, quotes?: boolean }} [opts]
 * @returns {DelimitedDoc}
 */
export function parseDelimited(input, { kind = 'csv', delimiter, quotes = true } = {}) {
  let text = String(input ?? '');
  const bom = text.charCodeAt(0) === 0xfeff;
  if (bom) text = text.slice(1);
  const delim = delimiter || detectDelimiter(text, kind);
  const lineEnding = detectLineEnding(text);
  /** @type {string[][]} */
  const rows = [];
  /** @type {boolean[][]} */
  const quoted = [];
  let row = [];
  let rowQuoted = [];
  let field = '';
  let fieldQuoted = false;
  let inQuotes = false;
  let i = 0;
  const endField = () => { row.push(field); rowQuoted.push(fieldQuoted); field = ''; fieldQuoted = false; };
  const endRow = () => { endField(); rows.push(row); quoted.push(rowQuoted); row = []; rowQuoted = []; };

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (quotes && ch === '"' && field === '' && !fieldQuoted) { inQuotes = true; fieldQuoted = true; i += 1; continue; }
    if (ch === delim) { endField(); i += 1; continue; }
    if (ch === '\r' || ch === '\n') {
      endRow();
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  const trailingNewline = text.length > 0 && /[\r\n]$/.test(text) && !inQuotes;
  if (text.length > 0 && !trailingNewline) endRow();
  return { rows, quoted, delimiter: delim, lineEnding, bom, trailingNewline, literal: !quotes };
}

/**
 * Quote a field when required, or when it was quoted in the source file.
 * @param {string} value
 * @param {string} delimiter
 * @param {boolean} wasQuoted
 * @returns {string}
 */
export function formatField(value, delimiter, wasQuoted = false) {
  const text = String(value ?? '');
  const needs = text.includes(delimiter) || text.includes('"') || text.includes('\n') || text.includes('\r');
  if (!needs && !wasQuoted) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 * Serialize rows back to text using the source file's delimiter, line ending, and BOM.
 * @param {Pick<DelimitedDoc, 'rows'|'delimiter'|'lineEnding'|'bom'|'trailingNewline'|'literal'> & { quoted?: boolean[][] }} doc
 * @returns {string}
 */
export function serializeDelimited(doc) {
  const { rows, delimiter, lineEnding, bom, trailingNewline } = doc;
  const quoted = doc.quoted || [];
  const body = rows
    .map((row, r) => row.map((cell, c) => (doc.literal ? String(cell ?? '') : formatField(cell, delimiter, Boolean(quoted[r]?.[c])))).join(delimiter))
    .join(lineEnding);
  return `${bom ? '\uFEFF' : ''}${body}${trailingNewline && rows.length ? lineEnding : ''}`;
}

/**
 * Decode CSV bytes as UTF-8 while keeping a leading BOM as U+FEFF (TextDecoder strips it by default).
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeDelimitedBytes(bytes) {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
}

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
export function encodeDelimitedText(text) {
  return new TextEncoder().encode(text);
}
