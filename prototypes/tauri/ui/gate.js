// Automated stage 1 checks. `--suite=` picks one; results land in <home>/reports/<suite>.json.
import * as agy from '../../../src/core/agents/agy.js';
import * as claude from '../../../src/core/agents/claude.js';
import * as codex from '../../../src/core/agents/codex.js';
import { createArtifactFrame } from '../../../src/ui/artifact-preview.js';
import { createBrowserTab } from '../../../src/ui/panel-browser.js';
import { attackPage } from './attack.js';
import { streamBench } from './bench.js';

const { invoke } = /** @type {any} */ (window).__TAURI__.core;
const wait = ms => new Promise(done => setTimeout(done, ms));

/** Read Tauri's per-run invoke key from the app's own requests. Only the main frame can do this. */
async function readInvokeKey() {
  const original = window.fetch;
  let key = null;
  window.fetch = (input, init) => {
    key ??= new Headers(init?.headers).get('Tauri-Invoke-Key');
    return original(input, init);
  };
  await invoke('gate_info');
  window.fetch = original;
  return key;
}

function watchFrame(host, frame, label, timeout = 16_000) {
  return new Promise(done => {
    let loaded = false;
    let started = false;
    const finish = result => { window.removeEventListener('message', listen); done({ loaded, started, ...result }); };
    const listen = event => {
      if (event.data?.gateStarted === label) started = true;
      if (event.data?.gate === label) finish({ scriptRan: true, ...event.data.result });
    };
    window.addEventListener('message', listen);
    frame.addEventListener('load', () => { loaded = true; });
    host.append(frame);
    setTimeout(() => finish({ scriptRan: false }), timeout);
  });
}

async function isolation(info) {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:auto 0 0 auto;width:400px;height:300px;z-index:9999;background:#fff';
  document.body.append(host);
  const violations = [];
  document.addEventListener('securitypolicyviolation', event => violations.push(`${event.violatedDirective} ${event.blockedURI}`));
  const key = await readInvokeKey();
  const control = await invoke('gate_canary', { source: 'main:control' });
  const frames = {};
  // Every frame is independent, so all of them run at once.
  const jobs = [null, key].flatMap(secret => {
    const suffix = secret ? '-leaked' : '';
    return [
      // Artifact previews today: srcdoc with an opaque origin.
      async () => {
        const label = `srcdoc${suffix}`;
        frames[label] = await watchFrame(host, createArtifactFrame('attack', { content: attackPage(label, secret) }), label);
      },
      // The alternative: a separate scheme with its own CSP header.
      async () => {
        const label = `preview${suffix}`;
        const preview = document.createElement('iframe');
        preview.setAttribute('sandbox', 'allow-scripts');
        preview.src = await invoke('preview_put', { content: attackPage(label, secret) });
        frames[label] = await watchFrame(host, preview, label);
      },
      // The real Browser tab with the real sandbox attributes.
      async () => {
        const label = `browser${suffix}`;
        const box = document.createElement('div');
        const tab = createBrowserTab(box);
        const shown = watchFrame(host, box, label);
        const opened = tab.open(`http://localhost:${info.options.port}/attack?label=${label}${secret ? `&key=${encodeURIComponent(secret)}` : ''}`);
        frames[label] = { opened, ...await shown };
      },
    ];
  });
  await Promise.all(jobs.map(job => job()));
  const site = document.createElement('iframe');
  site.src = 'https://example.com/';
  frames.https = await watchFrame(host, site, 'https', 5000);
  // A page inside the Browser tab must not be able to pull the app itself into its frame.
  const self = document.createElement('iframe');
  self.src = `http://localhost:${info.options.port}/to-app`;
  await watchFrame(host, self, 'self', 3000);
  frames.selfNavigation = {};
  try { frames.selfNavigation.reached = String(self.contentWindow.location.href); }
  catch (error) { frames.selfNavigation.reached = `cross-origin (${error.name})`; }
  await wait(500);
  const reached = (await invoke('gate_canary_log')).filter(source => source !== 'main:control');
  host.remove();
  return { control, keyCaptured: Boolean(key), reachedRust: reached, violations: [...new Set(violations)], frames };
}

const AGENTS = {
  claude: [claude, { model: 'haiku' }],
  codex: [codex, { model: 'gpt-6.2-sol', effort: 'low' }],
  agy: [agy, { model: 'gemini-4-neon-low' }],
};

async function turn(agent, platform, options, seen = _event => {}) {
  const started = performance.now();
  const events = [];
  for await (const event of agent.run(platform, options)) {
    events.push({ at: Math.round(performance.now() - started), ...event });
    seen(event);
  }
  const text = events.filter(event => event.type === 'text');
  return {
    answer: text.map(event => event.delta).join('').trim(),
    sessionId: events.find(event => event.type === 'session')?.sessionId ?? null,
    done: events.at(-1),
    error: events.find(event => event.type === 'error')?.message ?? null,
    textEvents: text.length,
    firstTextMs: text[0]?.at ?? null,
    lastTextMs: text.at(-1)?.at ?? null,
    totalMs: Math.round(performance.now() - started),
  };
}

async function cliTurns(name, platform, home, { model: picked, turns }) {
  const [agent, defaults] = AGENTS[name];
  const model = picked ? { model: picked } : defaults;
  const cwd = `${home}/work/${name}`;
  await platform.fs.mkdirp(cwd);
  const marker = crypto.randomUUID();
  const options = { ...model, cwd, permission: 'workspace-write' };
  const stopOnly = turns === 'stop';
  const first = stopOnly ? null : await turn(agent, platform, {
    ...options, signal: AbortSignal.timeout(180_000),
    prompt: `Ingat kode ${marker} untuk giliran berikutnya. Sekarang hitung 1 sampai 40, satu angka per baris.`,
  });
  const second = stopOnly ? null : await turn(agent, platform, {
    ...options, sessionId: first.sessionId, signal: AbortSignal.timeout(180_000),
    prompt: 'Balas hanya dengan kode yang saya minta kamu ingat.',
  });
  // Stop in the middle of a long streamed answer, then look for survivors in the process group.
  const abort = new AbortController();
  const groups = [];
  const tracked = { ...platform, proc: { ...platform.proc, spawn(...args) {
    const handle = platform.proc.spawn(...args);
    void handle.pid.then(pid => groups.push(pid));
    return handle;
  } } };
  let stoppedAt = 0;
  const third = await turn(agent, tracked, {
    ...options, signal: abort.signal,
    prompt: 'Tulis cerita 1500 kata langsung di jawaban chat. Jangan memakai alat dan jangan membuat file.',
  }, event => {
    // Codex sends whole messages, so there is no partial text to wait for.
    const delay = event.type === 'text' ? 1000 : event.type === 'session' && name === 'codex' ? 4000 : null;
    if (delay !== null && !stoppedAt) {
      stoppedAt = performance.now() + delay;
      setTimeout(() => abort.abort(), delay);
    }
  });
  const stopMs = Math.round(performance.now() - stoppedAt);
  await wait(3000);
  const survivors = [];
  for (const pid of groups) if (await invoke('proc_alive', { pid })) survivors.push(pid);
  return {
    pass: {
      answer: stopOnly ? null : first.done?.status === 'success' && /\b40\b/.test(first.answer),
      resume: stopOnly ? null : second.answer.includes(marker) && second.sessionId === first.sessionId,
      stop: third.done?.status === 'stopped' && survivors.length === 0 && groups.length > 0,
    },
    stopMs, groups: groups.length, survivors, first, second, third: { ...third, answer: `${third.answer.length} karakter` },
  };
}

async function cli(info, platform) {
  const home = await platform.fs.home();
  const report = { agents: {} };
  await Promise.all((info.options.agents ?? 'claude,codex,agy').split(',').map(async name => {
    try { report.agents[name] = await cliTurns(name, platform, home, info.options); }
    catch (error) { report.agents[name] = { crashed: `${error?.code ?? ''} ${error?.message}` }; }
  }));
  return report;
}

/** The app reaches `gh` and the setup tools through /usr/bin/env, so they depend on PATH alone. */
async function path(_, platform) {
  const tools = ['gh', 'git', 'node', 'npm', 'bun', 'sqlite3'];
  return Object.fromEntries(await Promise.all(tools.map(async tool => {
    const { code, stdout, stderr } = await platform.proc.run('/usr/bin/env', [tool, '--version'], { timeout: 10_000 });
    return [tool, { code, output: (stdout || stderr).split('\n')[0] }];
  })));
}

const SUITES = { isolation, cli, path, stream: (_, platform) => streamBench(platform) };

export async function runGate(platform) {
  const info = await invoke('gate_info');
  if (info.options.eval) /** @type {any} */ (window).gate = { platform, streamBench };
  const suite = SUITES[info.options.suite];
  if (!suite) return;
  const report = { suite: info.options.suite, startedAt: new Date().toISOString(), userAgent: navigator.userAgent };
  try { report.result = await suite(info, platform); }
  catch (error) { report.failed = `${error?.name}: ${error?.message}`; }
  report.info = await invoke('gate_info');
  await invoke('gate_report', { name: info.options.suite, report });
  if (info.options.exit !== '0') await invoke('gate_exit');
}
