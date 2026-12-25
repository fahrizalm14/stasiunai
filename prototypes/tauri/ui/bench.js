// Speed checks shared by the Tauri window and Chrome (see chrome.js).
import { createMarkdownView } from '../../../src/ui/markdown.js';

const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))] ?? null;

/** Frame gaps while `work` runs; a gap above 50 ms is a visible stutter. */
async function frames(work) {
  const gaps = [];
  let last = performance.now();
  let live = true;
  const tick = now => { gaps.push(now - last); last = now; if (live) requestAnimationFrame(tick); };
  requestAnimationFrame(now => { last = now; requestAnimationFrame(tick); });
  const started = performance.now();
  await work();
  live = false;
  const round = value => value == null ? null : Math.round(value * 10) / 10;
  return {
    ms: Math.round(performance.now() - started), frames: gaps.length, median: round(quantile(gaps, 0.5)),
    p95: round(quantile(gaps, 0.95)), max: round(Math.max(...gaps)), over50ms: gaps.filter(gap => gap > 50).length,
  };
}

/** Render a growing answer the way a streaming turn does, at three answer lengths. Runs in any browser. */
export async function markdownBench() {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:60px 60px 60px 320px;overflow:auto;z-index:9999;background:var(--bg-surface)';
  document.body.append(host);
  const block = index => `## Bagian ${index}\n\nTeks **tebal** dengan \`kode\` dan [tautan](https://example.com).\n\n\`\`\`js\nconst nilai${index} = ${index};\nconsole.log(nilai${index});\n\`\`\`\n\n| a | b |\n|---|---|\n| ${index} | dua |\n\n`;
  const answer = Array.from({ length: 140 }, (_, index) => block(index)).join('');
  const report = {};
  for (const size of [2000, 8000, 20_000]) {
    const view = createMarkdownView({});
    host.replaceChildren(view.host);
    view.update(answer.slice(0, size));
    const scripted = [];
    report[size] = await frames(async () => {
      for (let step = 1; step <= 60; step++) {
        const started = performance.now();
        view.update(answer.slice(0, size + step * 48));
        host.scrollTop = host.scrollHeight;
        scripted.push(performance.now() - started);
        await new Promise(done => requestAnimationFrame(done));
      }
    });
    report[size].updateMedian = Math.round(quantile(scripted, 0.5) * 10) / 10;
  }
  host.remove();
  return report;
}

export async function streamBench(platform) {
  const report = {};
  // 20,000 JSON lines with multi-byte characters, flushed one by one.
  const lines = 20_000;
  let text = '';
  let chunks = 0;
  report.pipe = await frames(() => new Promise((done, fail) => {
    const handle = platform.proc.spawn('/usr/bin/perl', ['-e',
      `$|=1; for $i (1..${lines}) { print "{\\"n\\":$i,\\"t\\":\\"é—🚆 potongan jawaban\\"}\\n" }`]);
    handle.onOutput('stdout', chunk => { text += chunk; chunks++; });
    handle.onExit(done);
    handle.onError(fail);
    void handle.end();
  }));
  const rows = text.trim().split('\n');
  Object.assign(report.pipe, {
    chunks, lines: rows.length,
    intact: rows.length === lines && rows.every((row, index) => { const value = JSON.parse(row); return value.n === index + 1 && value.t.startsWith('é—🚆'); }),
  });
  const spawned = [];
  for (let index = 0; index < 30; index++) {
    const started = performance.now();
    await platform.proc.run('/usr/bin/true', []);
    spawned.push(performance.now() - started);
  }
  report.shortProcessMs = { median: Math.round(quantile(spawned, 0.5) * 10) / 10, p95: Math.round(quantile(spawned, 0.95) * 10) / 10 };
  report.markdown = await markdownBench();
  return report;
}
