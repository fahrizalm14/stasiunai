// Turns a tool's inputSchema into simple form fields and checks the answers before a direct call.
// The server still validates; this only prevents calls that cannot be right.
import { asList, isRecord, str, type Loose } from '../untrusted.js';

export type FieldType = 'text' | 'number' | 'integer' | 'boolean' | 'choice' | 'json';

export interface InputField {
  name: string;
  label: string;
  description: string;
  type: FieldType;
  required: boolean;
  choices: string[];
  initial: string;
}

const MAX_FIELDS = 40;

function fieldType(schema: Loose): FieldType {
  if (asList(schema.enum).length) return 'choice';
  const type = Array.isArray(schema.type) ? schema.type.find(item => item !== 'null') : schema.type;
  if (type === 'string') return 'text';
  if (type === 'number' || type === 'integer' || type === 'boolean') return type;
  return 'json';
}

const shown = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '');

export function inputFields(inputSchema: unknown): InputField[] {
  const schema: Loose = isRecord(inputSchema) ? inputSchema : {};
  const properties: Loose = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(asList(schema.required).filter(item => typeof item === 'string'));
  const entries = Object.entries(properties);
  if (entries.length > MAX_FIELDS || [...required].some(name => !Object.hasOwn(properties, name))) {
    throw new Error('Masukan alat ini tidak dapat diisi dari pintasan. Minta agen menjalankannya.');
  }
  return entries.map(([name, value]) => {
    const item: Loose = isRecord(value) ? value : {};
    return {
      name, label: (str(item.title) || name).slice(0, 80), description: str(item.description).slice(0, 300),
      type: fieldType(item), required: required.has(name),
      choices: asList(item.enum).map(shown), initial: item.default === undefined ? '' : shown(item.default),
    };
  });
}

function parse(field: InputField, schema: Loose, raw: string): unknown {
  const fail = (reason: string) => new Error(`${field.label}: ${reason}`);
  if (field.type === 'choice') {
    const index = field.choices.indexOf(raw);
    if (index < 0) throw fail('pilih salah satu nilai.');
    return asList(schema.enum)[index];
  }
  if (field.type === 'boolean') return raw === 'true';
  if (field.type === 'number' || field.type === 'integer') {
    const value = Number(raw);
    if (!Number.isFinite(value) || (field.type === 'integer' && !Number.isInteger(value))) {
      throw fail(field.type === 'integer' ? 'isi dengan bilangan bulat.' : 'isi dengan angka.');
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) throw fail(`minimal ${schema.minimum}.`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) throw fail(`maksimal ${schema.maximum}.`);
    return value;
  }
  if (field.type === 'json') {
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw fail('isi dengan JSON yang valid.'); }
    if ((schema.type === 'array' && !Array.isArray(value)) || (schema.type === 'object' && !isRecord(value))) {
      throw fail(schema.type === 'array' ? 'isi dengan daftar JSON.' : 'isi dengan objek JSON.');
    }
    return value;
  }
  if (typeof schema.minLength === 'number' && raw.length < schema.minLength) throw fail(`minimal ${schema.minLength} karakter.`);
  if (typeof schema.maxLength === 'number' && raw.length > schema.maxLength) throw fail(`maksimal ${schema.maxLength} karakter.`);
  return raw;
}

/** Tool arguments from form answers. Empty optional fields are left out. */
export function readInput(inputSchema: unknown, answers: Record<string, string>): Loose {
  const schema: Loose = isRecord(inputSchema) ? inputSchema : {};
  const properties: Loose = isRecord(schema.properties) ? schema.properties : {};
  const result: Loose = {};
  for (const field of inputFields(inputSchema)) {
    const raw = answers[field.name] ?? '';
    if (!raw.trim()) {
      if (field.required) throw new Error(`${field.label}: wajib diisi.`);
      continue;
    }
    const property = properties[field.name];
    // Own property on a plain object, whatever name the server chose.
    Object.defineProperty(result, field.name, {
      value: parse(field, isRecord(property) ? property : {}, raw), enumerable: true, configurable: true, writable: true,
    });
  }
  return result;
}
