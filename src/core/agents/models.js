import { absoluteCommand } from './common.js';

/** @typedef {import('../../platform/contract.js').Platform} Platform */
/** @typedef {'low'|'medium'|'high'|'max'} Effort */
/** @typedef {{id: string, label: string, efforts: Effort[], variants?: Partial<Record<Effort, string>>}} Model */

export const EFFORTS = /** @type {Effort[]} */ (['low', 'medium', 'high', 'max']);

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

export function parseClaudeModels(models) {
  if (!Array.isArray(models)) return [];
  return models.filter(entry => typeof entry?.value === 'string' && entry.value && entry.value !== 'default'
    && entry.overflow !== true).map(entry => {
    const levels = entry.supportsEffort && Array.isArray(entry.supportedEffortLevels) ? entry.supportedEffortLevels : [];
    return {
      id: entry.value,
      label: entry.displayName || entry.resolvedModel || entry.value,
      efforts: EFFORTS.filter(effort => levels.includes(mapEffort('claude', effort))),
    };
  });
}

const claudeModels = () => ['fable', 'opus', 'sonnet', 'haiku'].map(id => ({
  id, label: id[0].toUpperCase() + id.slice(1), efforts: [...EFFORTS],
}));

const claudeProbeArgs = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--no-session-persistence', '--tools', '', '--setting-sources', 'project', '--strict-mcp-config',
  '--disable-slash-commands'];
const claudeProbe = { type: 'control_request', request_id: 'probe-models', request: { subtype: 'initialize' } };

/**
 * Ask the CLI for its model list through the `initialize` control request, then stop it.
 * The response also carries account data: only `models` may leave this function, and raw output
 * must never reach logs or error messages.
 * @param {Platform} platform @param {string|undefined} command @param {number} timeout
 */
async function probeClaudeModels(platform, command, timeout) {
  const home = await platform.fs.home();
  // An app-owned folder keeps the "project" settings source free of any user project.
  const cwd = `${home}/.stasiunai`;
  await platform.fs.mkdirp(cwd);
  const handle = platform.proc.spawn(absoluteCommand(command ?? `${home}/.local/bin/claude`), claudeProbeArgs, { cwd });
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      buffer = '';
      void handle.kill('SIGKILL').catch(() => {});
      if (models?.length) resolve(models);
      else reject(new Error('Daftar model Claude gagal dimuat.'));
    };
    const timer = setTimeout(() => finish(), timeout);
    handle.onOutput('stdout', chunk => {
      if (settled) return;
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        if (record?.type !== 'control_response' || record.response?.request_id !== claudeProbe.request_id) continue;
        finish(parseClaudeModels(record.response.response?.models));
        return;
      }
    });
    handle.onError(() => finish());
    handle.onExit(() => finish());
    handle.write(JSON.stringify(claudeProbe) + '\n').catch(() => finish());
  });
}

async function loadModels(agent, platform, command, timeout) {
  if (agent === 'claude') return probeClaudeModels(platform, command, timeout);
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
 * @param {{refresh?: boolean, command?: string, timeout?: number}} [options] `timeout` applies to the Claude probe.
 * @returns {Promise<Model[]>}
 */
export async function listModels(agent, platform, { refresh = false, command, timeout = 15_000 } = {}) {
  if (!platform || typeof platform !== 'object') {
    if (agent === 'claude') return claudeModels();
    throw Object.assign(new Error('Platform diperlukan untuk memuat daftar model.'), { code: 'EINVAL' });
  }
  const cache = modelCache.get(platform) ?? new Map();
  modelCache.set(platform, cache);
  const key = `${agent}:${command ?? ''}`;
  if (!refresh && cache.has(key)) return cache.get(key);
  const pending = loadModels(agent, platform, command, timeout);
  cache.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    // The static aliases are not cached, so the next call probes the CLI again.
    if (agent === 'claude') return claudeModels();
    throw error;
  }
}
