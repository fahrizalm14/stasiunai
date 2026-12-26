import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildArgs as claudeArgs, parseLine as claudeParse } from '../src/core/agents/claude.js';
import { buildArgs as codexArgs, parseLine as codexParse } from '../src/core/agents/codex.js';
import { buildArgs as agyArgs, parseLine as agyParse } from '../src/core/agents/agy.js';
import type { AgentEvent, AgentOptions } from '../src/core/agents/common.js';
import type { ExecResult } from '../src/platform/contract.js';
import { createNodePlatform } from '../src/platform/node.js';

interface AgentConfig {
  command: string;
  args: (opts: AgentOptions) => string[];
  parse: (line: string, state: Record<string, unknown>) => AgentEvent[];
  model: string;
  effort?: string;
}

const catalogs = ['tools', 'slash_commands', 'skills', 'plugins', 'agents', 'mcp_servers'];
const sampleDir = fileURLToPath(new URL('../docs/reference/cli-samples/', import.meta.url));
const platform = createNodePlatform();
const home = homedir();
const invalidModel = 'stasiunai-model-does-not-exist';
const sampleText = 'stasiunai-sampel-5729';

const agents: Record<string, AgentConfig> = {
  claude: { command: join(home, '.local/bin/claude'), args: claudeArgs, parse: claudeParse, model: 'haiku' },
  codex: {
    command: process.execPath,
    args: opts => [
      join(home, '.bun/install/global/node_modules/@openai/codex/bin/codex.js'), ...codexArgs(opts),
    ],
    parse: codexParse,
    model: 'gpt-6.2-sol',
    effort: 'low',
  },
  agy: { command: join(home, '.local/bin/agy'), args: agyArgs, parse: agyParse, model: 'gemini-4-neon-low' },
};

const scenarios = {
  read: 'Baca file input.txt memakai alat baca file. Balas tepat dengan isi file tersebut.',
  ls: 'Jalankan perintah shell ls di folder kerja ini dan laporkan nama file yang muncul.',
  edit: 'Gunakan alat tulis untuk membuat created.txt berisi "baru", lalu edit input.txt menjadi "diubah".',
  'invalid-model': 'Balas tepat dengan kata pong.',
};

function compact(stdout: string) {
  return stdout.split('\n').map(line => {
    try {
      const record: unknown = JSON.parse(line);
      let changed = false;
      const result = JSON.stringify(record, (key, value: unknown) => {
        if (!Array.isArray(value) || (!catalogs.includes(key) && value.length <= 50)) return value;
        changed = true;
        return `[${value.length} items removed]`;
      });
      return changed ? result : line;
    } catch {
      return line;
    }
  }).join('\n');
}

async function scenarioWorked(scenario: string, cwd: string, events: AgentEvent[]) {
  const answer = events.filter(event => event.type === 'text').map(event => event.delta).join('');
  if (scenario === 'read') return answer.includes(sampleText);
  if (scenario === 'ls') {
    return events.some(event => event.type === 'step' && event.kind === 'command'
      && /\bls\b/.test(`${event.title} ${event.detail}`));
  }
  const read = (file: string) => readFile(join(cwd, file), 'utf8').then(text => text.trim(), (error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  });
  const [created, edited] = await Promise.all([read('created.txt'), read('input.txt')]);
  return created === 'baru' && edited === 'diubah';
}

async function record(agent: string, config: AgentConfig, scenario: string, prompt: string, cwd: string) {
  await mkdir(cwd);
  await writeFile(join(cwd, 'input.txt'), sampleText + '\n');
  const failing = scenario === 'invalid-model';
  const opts: AgentOptions = {
    prompt, cwd,
    model: failing ? invalidModel : config.model,
    effort: config.effort,
    permission: 'workspace-write',
  };
  let result: ExecResult;
  try {
    result = await platform.proc.run(config.command, config.args(opts), { cwd, timeout: 240_000 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    result = { stdout: '', stderr: message, code: null, signal: null, truncated: false };
  }
  const { stdout, ...meta } = result;
  const name = `${agent}-${scenario}`;
  await Promise.all([
    writeFile(join(sampleDir, `${name}.jsonl`), compact(stdout)),
    writeFile(join(sampleDir, `${name}.meta.json`), JSON.stringify(meta, null, 2) + '\n'),
  ]);
  const state = {};
  const events = stdout.split('\n').flatMap(line => config.parse(line, state));
  const errors = events.filter(event => event.type === 'error').map(event => event.message);
  const diagnostic = [meta.stderr, ...errors].join(' ');
  const expected = failing
    ? /model/i.test(diagnostic) && /unknown|invalid|not (?:available|found|recognized|supported)|does not exist/i.test(diagnostic)
    : meta.code === 0 && events.some(event => event.type === 'done' && event.status === 'success')
      && await scenarioWorked(scenario, cwd, events);
  if (!expected || meta.truncated) process.exitCode = 1;
  const note = meta.truncated ? ' (terpotong)' : !expected ? ' (hasil di luar skenario)' : '';
  console.log(`${name}: exit ${meta.code ?? meta.signal ?? 'spawn error'}${note}`);
}

async function main() {
  const temp = await mkdtemp(join(tmpdir(), 'stasiunai-samples-'));
  try {
    await mkdir(sampleDir, { recursive: true });
    for (const [agent, config] of Object.entries(agents)) {
      for (const [scenario, prompt] of Object.entries(scenarios)) {
        await record(agent, config, scenario, prompt, join(temp, `${agent}-${scenario}`));
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
