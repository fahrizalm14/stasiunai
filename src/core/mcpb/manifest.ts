// Validate an MCPB manifest (https://github.com/modelcontextprotocol/mcpb, MANIFEST.md) and build its start command.
import { asList, isRecord, str, type Loose } from '../untrusted.js';

export const MANIFEST_VERSIONS = ['0.1', '0.2', '0.3', '0.4'];
const SERVER_TYPES = ['node', 'python', 'binary', 'uv'] as const;
const FIELD_TYPES = ['string', 'number', 'boolean', 'directory', 'file'] as const;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export type RuntimeName = 'node' | 'python';
export type ConfigValue = string | number | boolean | string[];
export type ConfigValues = Record<string, ConfigValue>;

export interface ConfigField {
  key: string;
  type: typeof FIELD_TYPES[number];
  title: string;
  description: string;
  required: boolean;
  multiple: boolean;
  sensitive: boolean;
  fallback?: ConfigValue;
  min?: number;
  max?: number;
}

export interface BundleManifest {
  name: string;
  title: string;
  version: string;
  description: string;
  author: string;
  type: typeof SERVER_TYPES[number];
  entryPoint: string;
  /** `node`, `python`, or a program inside the package. */
  command: { runtime: RuntimeName } | { file: string };
  args: string[];
  env: Record<string, string>;
  fields: ConfigField[];
  platforms: string[];
  runtimes: Partial<Record<RuntimeName, string>>;
}

const invalid = (reason: string) => new Error(`manifest.json tidak valid: ${reason}`);

function text(value: unknown, label: string, limit: number, required = true): string {
  const clean = str(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if ((value !== undefined && typeof value !== 'string') || (required && !clean) || clean.length > limit) throw invalid(`${label} salah atau kosong.`);
  return clean;
}

/** Relative path of a package file, from `server/x`, `./server/x` or `${__dirname}/server/x`. */
function packagePath(value: string): string | null {
  const path = value.replace(/^\$\{__dirname\}(?:\/|\$\{\/\}|\$\{pathSeparator\})/, '').replace(/^\.\//, '');
  return !path || path.startsWith('/') || path.includes('\\') || path.includes('${') || path.split('/').some(part => !part || part === '.' || part === '..') ? null : path;
}

function configField(key: string, raw: unknown): ConfigField {
  if (!isRecord(raw) || !/^[A-Za-z0-9_.-]{1,64}$/.test(key) || key === '__proto__') throw invalid(`konfigurasi "${key.slice(0, 40)}" salah.`);
  const type = FIELD_TYPES.find(name => name === raw.type);
  if (!type) throw invalid(`jenis konfigurasi "${key}" tidak dikenal.`);
  const field: ConfigField = {
    key, type, title: text(raw.title, `judul konfigurasi "${key}"`, 200, false) || key,
    description: text(raw.description, `keterangan konfigurasi "${key}"`, 2000, false),
    required: raw.required === true, multiple: raw.multiple === true && (type === 'directory' || type === 'file'), sensitive: raw.sensitive === true,
    ...(typeof raw.min === 'number' ? { min: raw.min } : {}), ...(typeof raw.max === 'number' ? { max: raw.max } : {}),
  };
  if (raw.default !== undefined) field.fallback = configValue(field, raw.default);
  return field;
}

/** Check one value against its field. Throws a message that names the field. */
export function configValue(field: ConfigField, value: unknown): ConfigValue {
  const wrong = (reason: string) => new Error(`${field.title}: ${reason}`);
  if (field.multiple) {
    const list = Array.isArray(value) ? value : [value];
    if (list.length > 100 || !list.every((item): item is string => typeof item === 'string' && !item.includes('\0'))) throw wrong('isi dengan daftar alamat.');
    return list.filter(Boolean);
  }
  if (field.type === 'boolean') {
    if (typeof value !== 'boolean') throw wrong('pilih aktif atau tidak.');
    return value;
  }
  if (field.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw wrong('isi dengan angka.');
    if (value < (field.min ?? -Infinity)) throw wrong(`minimal ${field.min}.`);
    if (value > (field.max ?? Infinity)) throw wrong(`maksimal ${field.max}.`);
    return value;
  }
  if (typeof value !== 'string' || value.length > 32_768 || value.includes('\0')) throw wrong('isi dengan teks.');
  return value;
}

/** Tells whether the package has a file. */
export type PackageFiles = { has: (name: string) => boolean };

export function parseManifest(source: string, files: PackageFiles): BundleManifest {
  let raw: unknown;
  try { raw = JSON.parse(source); } catch { throw invalid('bukan JSON.'); }
  if (!isRecord(raw)) throw invalid('bukan objek JSON.');
  const schema = raw.manifest_version ?? raw.dxt_version;
  if (typeof schema !== 'string' || !MANIFEST_VERSIONS.includes(schema)) {
    throw new Error(`Versi manifest ${typeof schema === 'string' ? schema.slice(0, 20) : 'tidak ada'} belum didukung. Yang didukung: ${MANIFEST_VERSIONS.join(', ')}.`);
  }
  const version = text(raw.version, 'versi paket', 64);
  if (!SEMVER.test(version)) throw invalid('versi paket bukan versi semantik, misalnya 1.0.0.');
  const server: Loose = isRecord(raw.server) ? raw.server : {};
  const type = SERVER_TYPES.find(name => name === server.type);
  if (!type) throw invalid('jenis server tidak dikenal.');
  const entryPoint = packagePath(text(server.entry_point, 'entry_point', 1024));
  if (!entryPoint) throw invalid('entry_point harus berada di dalam paket.');
  if (!files.has(entryPoint)) throw invalid(`entry_point ${entryPoint} tidak ada di paket.`);
  const compatibility: Loose = isRecord(raw.compatibility) ? raw.compatibility : {};
  const runtimes: Loose = isRecord(compatibility.runtimes) ? compatibility.runtimes : {};
  const start = startConfig(type, server.mcp_config, entryPoint, files);
  const fields = Object.entries(isRecord(raw.user_config) ? raw.user_config : {});
  if (fields.length > 100) throw invalid('konfigurasinya terlalu banyak.');
  const manifest: BundleManifest = {
    name: text(raw.name, 'nama paket', 200), title: text(raw.display_name, 'nama tampilan', 200, false) || text(raw.name, 'nama paket', 200),
    version, description: text(raw.description, 'deskripsi', 4000), author: text(isRecord(raw.author) ? raw.author.name : undefined, 'nama pembuat', 200),
    type, entryPoint, ...start, fields: fields.map(([key, value]) => configField(key, value)),
    platforms: asList(compatibility.platforms).filter((item): item is string => typeof item === 'string'),
    runtimes: {
      ...(typeof runtimes.node === 'string' ? { node: runtimes.node } : {}),
      ...(typeof runtimes.python === 'string' ? { python: runtimes.python } : {}),
    },
  };
  const known = new Set(manifest.fields.map(field => field.key));
  for (const value of [...manifest.args, ...Object.values(manifest.env)]) {
    for (const [, key] of value.matchAll(/\$\{user_config\.([^}]*)\}/g)) if (!known.has(key)) throw invalid(`konfigurasi "${key.slice(0, 40)}" dipakai tetapi tidak didaftarkan.`);
  }
  return manifest;
}

function startConfig(type: BundleManifest['type'], value: unknown, entryPoint: string, files: PackageFiles): Pick<BundleManifest, 'command' | 'args' | 'env'> {
  // Shown to the user with a reason, never started.
  if (type === 'uv') return { command: { file: entryPoint }, args: [], env: {} };
  if (!isRecord(value)) throw invalid('mcp_config tidak ada.');
  const overrides: Loose = isRecord(value.platform_overrides) ? value.platform_overrides : {};
  const own: Loose = isRecord(overrides.darwin) ? overrides.darwin : {};
  const command = text(own.command ?? value.command, 'perintah server', 1024);
  const args = own.args ?? value.args ?? [];
  const env: Loose = { ...(isRecord(value.env) ? value.env : {}), ...(isRecord(own.env) ? own.env : {}) };
  if (!Array.isArray(args) || args.length > 200 || !args.every((item): item is string => typeof item === 'string' && !item.includes('\0'))) throw invalid('argumen server salah.');
  const pairs = Object.entries(env).map(([name, item]): [string, string] => {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) || typeof item !== 'string' || item.includes('\0')) throw invalid('variabel lingkungan server salah.');
    return [name, item];
  });
  const start = { args, env: Object.fromEntries(pairs) };
  if (command === 'node') return { command: { runtime: 'node' }, ...start };
  if (command === 'python' || command === 'python3') return { command: { runtime: 'python' }, ...start };
  const file = packagePath(command);
  // Programs from the user's PATH or system folders are not part of the reviewed package.
  if (!file || !files.has(file)) throw invalid(`perintah "${command.slice(0, 80)}" bukan node, python, atau program di dalam paket.`);
  return { command: { file }, ...start };
}

/** Values for the start command: stored configuration over defaults. Throws when something required is missing. */
export function resolveConfig(manifest: BundleManifest, stored: unknown): ConfigValues {
  const values: ConfigValues = {};
  for (const field of manifest.fields) {
    const given = isRecord(stored) && Object.hasOwn(stored, field.key) ? stored[field.key] : undefined;
    const value = given === undefined || given === '' ? field.fallback : configValue(field, given);
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) {
      if (field.required) throw new Error(`${field.title} wajib diisi.`);
      continue;
    }
    values[field.key] = value;
  }
  return values;
}

/** Replace the documented variables once; replaced text is never expanded again. */
export function expandStart(manifest: BundleManifest, folder: string, home: string, config: ConfigValues): { args: string[]; env: Record<string, string> } {
  const fixed: Record<string, string> = {
    __dirname: folder, HOME: home, DESKTOP: `${home}/Desktop`, DOCUMENTS: `${home}/Documents`, DOWNLOADS: `${home}/Downloads`, pathSeparator: '/', '/': '/',
  };
  const paths = (value: string) => value.replace(/\$\{([^}]+)\}/g, (whole, name: string) => Object.hasOwn(fixed, name) ? fixed[name] : whole);
  const lookup = (key: string): string[] => {
    const value = Object.hasOwn(config, key) ? config[key] : undefined;
    if (value === undefined) return [];
    // Only defaults and folder choices may use path variables; other text is passed exactly as typed.
    const field = manifest.fields.find(item => item.key === key);
    const list = Array.isArray(value) ? value : [String(value)];
    return field?.type === 'directory' || field?.type === 'file' || value === field?.fallback ? list.map(paths) : list;
  };
  const fill = (value: string) => value.replace(/\$\{([^}]+)\}/g, (whole, name: string) => name.startsWith('user_config.')
    ? lookup(name.slice(12)).join(',') : Object.hasOwn(fixed, name) ? fixed[name] : whole);
  const alone = (value: string) => /^\$\{user_config\.([^}]+)\}$/.exec(value)?.[1];
  return {
    // A lone value expands to one argument per item, and to none when it is not set.
    args: manifest.args.flatMap(arg => { const key = alone(arg); return key === undefined ? [fill(arg)] : lookup(key); }),
    env: Object.fromEntries(Object.entries(manifest.env).filter(([, value]) => { const key = alone(value); return key === undefined || lookup(key).length > 0; })
      .map(([name, value]) => [name, fill(value)])),
  };
}

export function secretValues(manifest: BundleManifest, config: ConfigValues): string[] {
  return manifest.fields.filter(field => field.sensitive).flatMap(field => config[field.key] ?? []).map(String).filter(value => value.length >= 4);
}
