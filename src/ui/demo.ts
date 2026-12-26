// Demo fallback for Stage 2 UI development when Stage 1 agent/platform modules are not yet present.

/**
 * @typedef {import('./agents.js').ModelInfo} ModelInfo
 */

/** @type {Record<string, ModelInfo[]>} */
export const DEMO_MODELS = {
  claude: [
    { id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'fable', label: 'Fable', efforts: ['low', 'medium', 'high'] },
    { id: 'haiku', label: 'Haiku', efforts: ['low', 'medium'] },
  ],
  codex: [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-reserve', label: 'GPT Reserve', efforts: ['low', 'medium'] },
  ],
  agy: [
    { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'max'], variants: {
      low: 'gemini-4-neon-low', medium: 'gemini-4-neon-medium', high: 'gemini-4-neon-high', max: 'gemini-4-neon-xhigh',
    } },
    { id: 'gemini-4-flash', label: 'Gemini 4 Flash', efforts: ['low', 'medium', 'high'] },
  ],
};

/**
 * Return demo model list for an agent.
 * @param {string} agent
 * @returns {Promise<ModelInfo[]>}
 */
export async function listDemoModels(agent) {
  return DEMO_MODELS[agent] ? DEMO_MODELS[agent].map((m) => ({ ...m, efforts: [...m.efforts] })) : [];
}

/**
 * Sleep that aborts promptly when an AbortSignal fires.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<boolean>} true if completed, false if aborted
 */
function delay(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Generate a simulated stream of AgentEvents for UI testing without real CLIs.
 * @param {string} agent
 * @param {{
 *   prompt: string,
 *   cwd?: string,
 *   model?: string,
 *   effort?: string,
 *   permission?: string,
 *   sessionId?: string,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {AsyncGenerator<any>}
 */
export async function* runDemoAgent(agent, opts) {
  const signal = opts.signal;
  const sessionId = opts.sessionId || `demo-${agent}-${Math.random().toString(36).slice(2, 8)}`;
  const promptText = (opts.prompt || '').trim();
  const cwd = opts.cwd || '~';
  const model = opts.model || DEMO_MODELS[agent]?.[0]?.id || 'default';
  const effort = opts.effort || 'medium';

  yield { type: 'session', sessionId };

  if (!(await delay(180, signal))) {
    yield { type: 'done', status: 'stopped' };
    return;
  }

  // Allow testing error and limit UI states easily in demo mode.
  if (promptText.toLowerCase() === '/error') {
    yield {
      type: 'error',
      code: 'DEMO_ERROR',
      message: 'Simulasi galat agen: proses berhenti dengan kode keluar 1.',
    };
    yield { type: 'done', status: 'error' };
    return;
  }

  if (promptText.toLowerCase() === '/limit') {
    yield {
      type: 'limit',
      status: 'blocked',
      agent,
      utilization: 1,
      resetsAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    yield {
      type: 'error',
      code: 'RATE_LIMIT',
      message: 'Batas penggunaan agen ini tercapai. Coba ganti ke agen lain untuk melanjutkan.',
    };
    yield { type: 'done', status: 'error' };
    return;
  }

  yield {
    type: 'step',
    kind: 'file',
    title: `Memeriksa folder kerja (${cwd})`,
    detail: `Membaca daftar file di ${cwd} dengan preset izin: ${opts.permission || 'edit'}.`,
    state: 'running',
  };

  if (!(await delay(420, signal))) {
    yield { type: 'done', status: 'stopped' };
    return;
  }

  yield {
    type: 'step',
    kind: 'file',
    title: `Memeriksa folder kerja (${cwd})`,
    detail: `Selesai membaca konteks proyek di ${cwd}.`,
    state: 'done',
  };

  yield {
    type: 'step',
    kind: 'command',
    title: 'Menyiapkan ringkasan jawaban',
    detail: `Menjalankan simulasi ${agent} (${model}, reasoning ${effort}).`,
    state: 'running',
  };

  if (!(await delay(360, signal))) {
    yield { type: 'done', status: 'stopped' };
    return;
  }

  yield {
    type: 'step',
    kind: 'command',
    title: 'Menyiapkan ringkasan jawaban',
    detail: `Sesi aktif: ${sessionId}`,
    state: 'done',
  };

  const isResume = Boolean(opts.sessionId);
  const replyChunks = [
    `Halo! Ini adalah respons **mode demo** dari **${agent}** (\`${model}\`, reasoning \`${effort}\`).\n\n`,
    isResume
      ? `Sesi sebelumnya (\`${sessionId}\`) berhasil dilanjutkan untuk folder \`${cwd}\`.\n\n`
      : `Sesi baru (\`${sessionId}\`) dimulai di folder \`${cwd}\`.\n\n`,
    `### Ringkasan pesan Anda\n`,
    `> ${promptText.replace(/\n/g, '\n> ') || '(pesan kosong)'}\n\n`,
    `Beberapa hal yang bisa dicoba di tampilan ini:\n`,
    `- Kirim pesan kedua untuk melihat sesi tetap dilanjutkan\n`,
    `- Ganti agen di kotak pesan untuk melihat pemisah perpindahan sesi\n`,
    `- Klik **Hentikan** saat teks mengalir, atau ketik \`/error\` untuk menguji tombol **Coba lagi**\n\n`,
    '```js\n// Contoh blok kode dengan sanitasi DOMPurify di shadow root\n',
    `const sesi = "${sessionId}";\nconsole.log("StasiunAI siap:", sesi);\n\`\`\`\n`,
  ];

  for (const chunk of replyChunks) {
    if (!(await delay(140, signal))) {
      yield { type: 'done', status: 'stopped' };
      return;
    }
    yield { type: 'text', delta: chunk };
  }

  yield {
    type: 'usage',
    inputTokens: Math.max(42, promptText.length * 2),
    outputTokens: 168,
  };
  yield { type: 'done', status: 'success' };
}

/**
 * Minimal in-memory fallback Platform when src/platform/fake.js is not yet available.
 * @returns {import('../platform/contract.js').Platform}
 */
export function createDemoPlatform() {
  return {
    kind: 'fake',
    async accessState() { return 'granted'; },
    async requestAccess() { return 'granted'; },
    proc: {
      spawn() {
        throw new Error('Mode demo tidak menjalankan proses CLI nyata.');
      },
      async run() {
        return { stdout: '', stderr: '', code: 0, signal: null, truncated: false };
      },
    },
    fs: {
      async readText() { return ''; },
      async writeText() {},
      async appendText() {},
      async list() { return []; },
      async exists() { return false; },
      async mkdirp() {},
      async trash() {},
      async rename() {},
      async home() { return '~'; },
    },
    pty: {
      spawn() {
        return {
          onData() {},
          onExit() {},
          async write() {},
          async resize() {},
          async kill() {},
        };
      },
    },
    app: {
      async notify() {},
      async setBadge() {},
      async openPath() {},
    },
  };
}
