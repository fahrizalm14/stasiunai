import { array, record, records, text } from './cli-data.js';
import type { AgentId } from '../types.js';
import type { Platform } from './common.js';
import { absoluteCommand } from './common.js';
import { isCliMissingError, locateCli } from './cli-locate.js';

export type Effort = 'low' | 'medium' | 'high' | 'max';

export interface ModelOptions {
  refresh?: boolean;
  command?: string;
  timeout?: number;
}

export interface Model {
  id: string;
  label: string;
  efforts: Effort[];
  variants?: Partial<Record<Effort, string>>;
}

export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'max'];

const effortByAgent = {
  claude: { low: 'low', medium: 'medium', high: 'high', max: 'max' },
  codex: { low: 'low', medium: 'medium', high: 'high', max: 'xhigh' },
  agy: { low: 'low', medium: 'medium', high: 'high', max: 'xhigh' },
};
const agySuffix = /-(low|medium|high|xhigh|max)$/i;
const modelCache = new WeakMap<Platform, Map<string, Promise<Model[]>>>();

function isEffort(value: unknown): value is Effort {
  return EFFORTS.some(effort => effort === value);
}

export function mapEffort(agent: AgentId, effort?: string) {
  return isEffort(effort) ? effortByAgent[agent][effort] : undefined;
}

export function agyModel(model?: string, effort?: string, variants?: Model['variants']) {
  if (effort === 'max' && /-max$/i.test(model ?? '')) return model;
  if (variants) return (isEffort(effort) ? variants[effort] : undefined) ?? model;
  const suffix = mapEffort('agy', effort);
  return model && suffix && agySuffix.test(model) ? model.replace(agySuffix, `-${suffix}`) : model;
}

export function parseCodexModels(source: string): Model[] {
  const data: unknown = JSON.parse(source);
  return records(record(data).models).flatMap(model => {
    const { slug, visibility } = model;
    if (typeof slug !== 'string' || !isSelectableCodexModel({ slug, visibility })) return [];
    const levels = array(model.supported_reasoning_levels)
      .map(level => typeof level === 'string' ? level : record(level).effort);
    return [{
      id: slug,
      label: text(model.display_name) || slug,
      efforts: EFFORTS.filter(effort => levels.includes(mapEffort('codex', effort))),
    }];
  });
}

export function isSelectableCodexModel({ slug, visibility }: { slug: string; visibility?: unknown }) {
  return slug !== 'codex-auto-review' && visibility !== 'hide' && visibility !== 'never';
}

function parseCodexDefaultModel(config: string): string {
  // Codex's default is a top-level TOML string, separate from profile overrides.
  let multiline = '';
  for (const line of config.split(/\r?\n/)) {
    if (multiline) {
      if (line.includes(multiline)) multiline = '';
      continue;
    }
    if (/^\s*\[/.test(line)) break;
    const value = line.match(/^\s*(?:model|"model"|'model')\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/)?.[1];
    if (value) return value[0] === "'" ? value.slice(1, -1) : text(JSON.parse(value) as unknown);
    const opening = line.match(/^[^#=]+=[ \t]*("""|''')/)?.[1];
    if (opening && line.indexOf(opening) === line.lastIndexOf(opening)) multiline = opening;
  }
  return '';
}

export async function readCodexDefaultModel(platform: Platform) {
  try {
    return parseCodexDefaultModel(await platform.fs.readText('~/.codex/config.toml'));
  } catch (error) {
    if (record(error).code === 'ENOENT') return '';
    throw error;
  }
}

function modelName(line: string) {
  return line.trim().replace(/^[│|]\s*|\s*[│|]$/g, '').trim();
}

export function parseAgyModels(text: string): Model[] {
  const rows = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/);
  const models = new Map<string, Omit<Model, 'efforts'>>();
  for (const row of rows) {
    const clean = modelName(row).replace(/^[-*]\s+/, '');
    if (/^(?:model[ _-]?id|id|model|available models)\b(?:\s|:|$)/i.test(clean)) continue;
    const columns = clean.split(/\s*[│|]\s*|\s{2,}|\t+/).filter(Boolean);
    const match = clean.match(/^([a-z\d]+(?:[._:/-][a-z\d]+)*)(?:\s+|:\s+|$)/i);
    const id = columns.length > 1 ? columns[0] : match?.[1];
    if (!id || !/^[a-z\d]+(?:[._:/-][a-z\d]+)*$/i.test(id)) continue;
    if (columns.length === 1 && !/[-:/]/.test(id)) continue;
    const name = columns[1] ?? clean.slice(id.length).replace(/^\s*(?::|[-–—])?\s*/, '');
    const variant = id.match(agySuffix)?.[1]?.toLowerCase();
    const base = variant ? id.replace(agySuffix, '') : id;
    const group = models.get(base) ?? { id, label: name || base };
    const effort = variant === 'xhigh' ? 'max' : variant;
    if (isEffort(effort)) {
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

export function parseClaudeModels(models: unknown): Model[] {
  return records(models).flatMap(entry => {
    const { value } = entry;
    if (typeof value !== 'string' || !value || value === 'default' || entry.overflow === true) return [];
    const levels = entry.supportsEffort ? array(entry.supportedEffortLevels) : [];
    return [{
      id: value,
      label: text(entry.displayName) || text(entry.resolvedModel) || value,
      efforts: EFFORTS.filter(effort => levels.includes(mapEffort('claude', effort))),
    }];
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
 */
async function probeClaudeModels(platform: Platform, command: string | undefined, timeout: number) {
  const { command: program } = await locateCli(platform, 'claude', { command });
  const home = await platform.fs.home();
  // An app-owned folder keeps the "project" settings source free of any user project.
  const cwd = `${home}/.stasiunai`;
  await platform.fs.mkdirp(cwd);
  const handle = platform.proc.spawn(absoluteCommand(program), claudeProbeArgs, { cwd });
  return new Promise<Model[]>((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (models?: Model[]) => {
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
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        let data: unknown;
        try {
          data = JSON.parse(line);
        } catch {
          continue;
        }
        const message = record(data);
        const response = record(message.response);
        if (message.type !== 'control_response' || response.request_id !== claudeProbe.request_id) continue;
        finish(parseClaudeModels(record(response.response).models));
        return;
      }
    });
    handle.onError(() => finish());
    handle.onExit(() => finish());
    handle.write(JSON.stringify(claudeProbe) + '\n').catch(() => finish());
  });
}

async function loadModels(agent: AgentId, platform: Platform, command: string | undefined, timeout: number): Promise<Model[]> {
  if (agent === 'claude') return probeClaudeModels(platform, command, timeout);
  if (agent === 'codex') {
    // Without a Codex program the cache is stale data, so it is not read.
    await locateCli(platform, 'codex');
    try {
      return parseCodexModels(await platform.fs.readText('~/.codex/models_cache.json'));
    } catch (error) {
      if (record(error).code === 'ENOENT') return [];
      throw error;
    }
  }
  const { command: cmd } = await locateCli(platform, 'agy', { command });
  const result = await platform.proc.run(absoluteCommand(cmd), ['models'], { timeout: 30_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Daftar model Antigravity gagal dimuat.');
  return parseAgyModels(result.stdout);
}

export async function listModels(agent: AgentId, platform?: Platform, { refresh = false, command, timeout = 15_000 }: ModelOptions = {}): Promise<Model[]> {
  if (!platform || typeof platform !== 'object') {
    if (agent === 'claude') return claudeModels();
    throw Object.assign(new Error('Platform diperlukan untuk memuat daftar model.'), { code: 'EINVAL' });
  }
  const cache = modelCache.get(platform) ?? new Map<string, Promise<Model[]>>();
  modelCache.set(platform, cache);
  const key = `${agent}:${command ?? ''}`;
  const cached = cache.get(key);
  if (!refresh && cached) return cached;
  const pending = loadModels(agent, platform, command, timeout);
  cache.set(key, pending);
  try {
    return await pending;
  } catch (error) {
    if (cache.get(key) === pending) cache.delete(key);
    // A missing CLI is reported as such: the static aliases would look like a working CLI.
    // The static aliases are not cached, so the next call probes the CLI again.
    if (agent === 'claude' && !isCliMissingError(error)) return claudeModels();
    throw error;
  }
}
