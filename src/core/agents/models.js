import { absoluteCommand } from './common.js';

/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {'low'|'medium'|'high'|'max'} Effort */
/** @typedef {{id: string, label: string, efforts: Effort[], variants?: Partial<Record<Effort, string>>}} Model */

export const EFFORTS = ['low', 'medium', 'high', 'max'];

const effortByAgent = {
  claude: { low: 'low', medium: 'medium', high: 'high', max: 'max' },
  codex: { low: 'low', medium: 'medium', high: 'high', max: 'xhigh' },
  agy: { low: 'low', medium: 'medium', high: 'high', max: 'xhigh' },
};
const agySuffix = /-(low|medium|high|xhigh|max)$/i;
const modelCache = new WeakMap();

export function mapEffort(agent, effort) {
  return Object.hasOwn(effortByAgent[agent] ?? {}, effort) ? effortByAgent[agent][effort] : undefined;
}

export function agyModel(model, effort, variants) {
  if (effort === 'max' && /-max$/i.test(model ?? '')) return model;
  if (variants) return variants[effort] ?? model;
  const suffix = mapEffort('agy', effort);
  return model && suffix && agySuffix.test(model) ? model.replace(agySuffix, `-${suffix}`) : model;
}

export function parseCodexModels(text) {
  const models = JSON.parse(text)?.models;
  if (!Array.isArray(models)) return [];
  return models.filter(model => typeof model?.slug === 'string' && isSelectableCodexModel(model)).map(model => {
    const levels = (Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [])
      .map(level => typeof level === 'string' ? level : level?.effort);
    return {
      id: model.slug,
      label: model.display_name || model.slug,
      efforts: EFFORTS.filter(effort => levels.includes(mapEffort('codex', effort))),
    };
  });
}

/** @param {{slug: string, visibility?: string}} model */
export function isSelectableCodexModel({ slug, visibility }) {
  return slug !== 'codex-auto-review' && visibility !== 'hide' && visibility !== 'never';
}

function parseCodexDefaultModel(config) {
  // Codex's default is a top-level TOML string, separate from profile overrides.
  let multiline = '';
  for (const line of config.split(/\r?\n/)) {
    if (multiline) {
      if (line.includes(multiline)) multiline = '';
      continue;
    }
    if (/^\s*\[/.test(line)) break;
    const value = line.match(/^\s*(?:model|"model"|'model')\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/)?.[1];
    if (value) return value[0] === "'" ? value.slice(1, -1) : JSON.parse(value);
    const opening = line.match(/^[^#=]+=[ \t]*("""|''')/)?.[1];
    if (opening && line.indexOf(opening) === line.lastIndexOf(opening)) multiline = opening;
  }
  return '';
}

/** @param {Platform} platform */
export async function readCodexDefaultModel(platform) {
  try {
    return parseCodexDefaultModel(await platform.fs.readText('~/.codex/config.toml'));
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function modelName(line) {
  return line.trim().replace(/^[│|]\s*|\s*[│|]$/g, '').trim();
}

export function parseAgyModels(text) {
  const rows = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/);
  const models = new Map();
  for (const row of rows) {
    const clean = modelName(row).replace(/^[-*]\s+/, '');
    if (/^(?:model[ _-]?id|id|model|available models)\b(?:\s|:|$)/i.test(clean)) continue;
    const columns = clean.split(/\s*[│|]\s*|\s{2,}|\t+/).filter(Boolean);
    const match = clean.match(/^([a-z\d]+(?:[._:/-][a-z\d]+)*)(?:\s+|:\s+|$)/i);
    const id = columns.length > 1 ? columns[0] : match?.[1];
    if (!id || !/^[a-z\d]+(?:[._:/-][a-z\d]+)*$/i.test(id)) continue;
    if (columns.length === 1 && !/[-:/]/.test(id)) continue;
    const name = columns[1] ?? clean.slice(id.length).replace(/^\s*(?::|[-–—])?\s*/, '');
    const variant = id.match(agySuffix)?.[1].toLowerCase();
    const base = variant ? id.replace(agySuffix, '') : id;
    const group = models.get(base) ?? { id, label: name || base };
    if (variant) {
      const effort = variant === 'xhigh' || variant === 'max' ? 'max' : variant;
      const variants = group.variants ??= {};
      if (!variants[effort] || variant === 'xhigh') variants[effort] = id;
      if (variant === 'low' || !agySuffix.test(group.id)) {
        group.id = id;
        group.label = name || base;
      }
      group.label = group.label.replace(/\s*\((?:low|medium|high|xhigh|max)\)\s*$/i, '');
    }
    models.set(base, group);
  }
  return [...models.values()].map(model => ({
    ...model, efforts: EFFORTS.filter(effort => model.variants?.[effort]),
  }));
}

const claudeModels = () => ['fable', 'opus', 'sonnet', 'haiku'].map(id => ({
  id, label: id[0].toUpperCase() + id.slice(1), efforts: [...EFFORTS],
}));

async function loadModels(agent, platform, command) {
  if (agent === 'claude') return claudeModels();
  if (agent === 'codex') {
    try {
      return parseCodexModels(await platform.fs.readText('~/.codex/models_cache.json'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  const cmd = command ?? `${await platform.fs.home()}/.local/bin/agy`;
  const result = await platform.proc.run(absoluteCommand(cmd), ['models'], { timeout: 30_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Daftar model Antigravity gagal dimuat.');
  return parseAgyModels(result.stdout);
}

/**
 * @param {'claude'|'codex'|'agy'} agent
 * @param {Platform} [platform]
 * @param {{refresh?: boolean, command?: string}} [options]
 * @returns {Promise<Model[]>}
 */
export async function listModels(agent, platform, { refresh = false, command } = {}) {
  if (agent === 'claude') return claudeModels();
  if (!platform || typeof platform !== 'object') {
    throw Object.assign(new Error('Platform diperlukan untuk memuat daftar model.'), { code: 'EINVAL' });
  }
  const cache = modelCache.get(platform) ?? new Map();
  modelCache.set(platform, cache);
  const key = `${agent}:${command ?? ''}`;
  if (!refresh && cache.has(key)) return cache.get(key);
  const pending = loadModels(agent, platform, command);
  cache.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  }
}
