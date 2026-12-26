// Offline simulation for issue #1. Uses production compaction with a deterministic summarizer.
import {
  COMPACT_PREAMBLE, COMPACT_TAIL_MESSAGES, createHandoffService, MAX_SUMMARY_CHARS,
  MAX_TAIL_MESSAGE_CHARS, MAX_TRANSCRIPT_CHARS,
} from '../src/core/handoff.js';
import { estimateTokens } from '../src/core/memory/limits.js';
import { APP_NOTE } from '../src/core/memory/prefix.js';
import { contextData } from '../src/core/memory/secrets.js';

const CONSTRAINT = 'WAJIB-JAGA-FORMAT';
const OLD_RULE = 'TARGET-V1';
const ACTIVE_RULE = 'TARGET-V2';
const FOLLOW_UP = 'Lanjutkan pekerjaan berdasarkan keputusan yang masih berlaku.';
const OUTPUT = 'Format dijaga dan pengerjaan dilanjutkan sesuai versi aktif.';
const CONTEXT_WINDOW = 16_000;
const ADAPTIVE_THRESHOLD = 0.75;
// Illustrative relative weights, independent of any provider or prices.
const CACHE_READ_WEIGHT = 0.1;
const CACHE_WRITE_WEIGHT = 1.25;

const decisions = new Map([
  [0, `Migrasikan pengaturan ke ${OLD_RULE}.`],
  [24, `Batalkan ${OLD_RULE}. Versi aktif sekarang ${ACTIVE_RULE}.`],
]);
const messages = Array.from({ length: 32 }, (_, index) => {
  const detail = ` Catatan sintetis tahap ${index + 1} mengenai perubahan pengaturan dan hasil pengujian.`.repeat(23);
  const text = index === 10
    ? `${detail.slice(0, 510)} ${CONSTRAINT} selama migrasi. ${detail.slice(510)}`
    : (decisions.get(index) ?? '') + detail;
  return { id: String(index + 1), role: index % 2 ? 'assistant' : 'user', text };
});

const history = messages.map(message => contextData(message.role, message.text)).join('\n');
const resumedContext = `${APP_NOTE}\n\n${history}`;
const activeTokens = estimateTokens(resumedContext);
const previousPrompt = `${APP_NOTE}\n\n${history.slice(0, history.lastIndexOf('\n'))}`;

interface Usage {
  calls: number;
  input: number;
  read: number;
  write: number;
  output: number;
}

function commonPrefixLength(previous: string, current: string) {
  const end = Math.min(previous.length, current.length);
  let index = 0;
  while (index < end && previous[index] === current[index]) index += 1;
  return index;
}

function requestUsage(prompt: string, output: string, previous: string, cacheEnabled: boolean): Usage {
  const input = estimateTokens(prompt);
  const read = cacheEnabled ? Math.floor(commonPrefixLength(previous, prompt) / 4) : 0;
  const write = cacheEnabled ? input - read : 0;
  return { calls: 1, input, read, write, output: estimateTokens(output) };
}

function addUsage(total: Usage, request: Usage) {
  for (const key of Object.keys(request) as (keyof Usage)[]) total[key] += request[key];
}

function emptyUsage(): Usage {
  return { calls: 0, input: 0, read: 0, write: 0, output: 0 };
}

function weightedUsage({ input, read, write, output }: Usage) {
  return input - read - write + read * CACHE_READ_WEIGHT + write * CACHE_WRITE_WEIGHT + output;
}

function simulatedSummary(prompt: string) {
  const active = prompt.lastIndexOf(ACTIVE_RULE) > prompt.lastIndexOf(OLD_RULE)
    ? ACTIVE_RULE
    : prompt.includes(OLD_RULE) ? OLD_RULE : '';
  return ['Migrasi pengaturan.', active, prompt.includes(CONSTRAINT) ? CONSTRAINT : ''].filter(Boolean).join(' ');
}

async function compactContext(internal: Usage) {
  const service = createHandoffService({
    store: {
      listMessages: async () => messages,
      getLastAgentSession: async () => null,
      getLatestHandoff: async () => null,
      addHandoff: async () => undefined,
    },
    async runTask(prompt) {
      const summary = simulatedSummary(prompt);
      addUsage(internal, requestUsage(prompt, summary, '', false));
      return summary;
    },
  });
  const packet = await service.compact({ conversationId: 'benchmark' });
  if (!packet) throw new Error('Pemadatan gagal.');
  return `${APP_NOTE}\n\n---\n\n${COMPACT_PREAMBLE}\n${contextData('pemadatan', packet.summary)}`;
}

function shouldCompact(turns: number, cacheEnabled: boolean) {
  if (activeTokens / CONTEXT_WINDOW < ADAPTIVE_THRESHOLD) return false;
  const estimatedPacket = estimateTokens(APP_NOTE) + estimateTokens(COMPACT_PREAMBLE) +
    estimateTokens(' '.repeat(MAX_SUMMARY_CHARS + COMPACT_TAIL_MESSAGES * (MAX_TAIL_MESSAGE_CHARS + 4)));
  const estimatedSummaryWork = estimateTokens(history) + Math.ceil(history.length / MAX_TRANSCRIPT_CHARS) * 500;
  const stableCost = cacheEnabled ? CACHE_READ_WEIGHT : 1;
  const resetCost = cacheEnabled ? CACHE_WRITE_WEIGHT - CACHE_READ_WEIGHT : 0;
  return (activeTokens - estimatedPacket) * turns * stableCost > estimatedSummaryWork + estimatedPacket * resetCost;
}

async function compare(strategy: string, turns: number, cacheEnabled: boolean) {
  const compact = strategy === 'manual' || (strategy === 'adaptif' && shouldCompact(turns, cacheEnabled));
  const internal = emptyUsage();
  const main = emptyUsage();
  let context = compact ? await compactContext(internal) : resumedContext;
  let previous = compact ? '' : previousPrompt;
  let successful = 0;
  for (let turn = 1; turn <= turns; turn += 1) {
    const prompt = `${context}\n\n${FOLLOW_UP} Langkah ${turn}.`;
    if (prompt.includes(CONSTRAINT) && prompt.lastIndexOf(ACTIVE_RULE) > prompt.lastIndexOf(OLD_RULE)) {
      successful += 1;
    }
    addUsage(main, requestUsage(prompt, OUTPUT, previous, cacheEnabled));
    previous = prompt;
    context = `${prompt}\n${OUTPUT}`;
  }
  const inputAndOutput = main.input + main.output + internal.input + internal.output;
  return {
    strategi: strategy,
    padat: compact ? 'ya' : 'tidak',
    berhasil: `${successful}/${turns}`,
    input: main.input,
    bacaCache: main.read,
    tulisCache: main.write,
    output: main.output,
    panggilanRingkasan: internal.calls,
    inputRingkasan: internal.input,
    outputRingkasan: internal.output,
    tokenPerTugas: successful ? Math.round(inputAndOutput / successful) : null,
    skorBerbobot: Math.round(weightedUsage(main) + weightedUsage(internal)),
  };
}

console.log('Simulasi sintetis · estimasi 1 token per 4 karakter · tanpa panggilan CLI');
console.log(`Konteks awal ${activeTokens}/${CONTEXT_WINDOW}. Skor memakai bobot ilustratif untuk baca/tulis cache ${CACHE_READ_WEIGHT}/${CACHE_WRITE_WEIGHT}.`);
for (const cacheEnabled of [true, false]) {
  for (const turns of [1, 8]) {
    console.log(`\n${turns} giliran · ${cacheEnabled ? 'cache prefiks tersedia' : 'cache tidak tersedia'}`);
    const results = await Promise.all(['resume', 'manual', 'adaptif'].map(strategy => compare(strategy, turns, cacheEnabled)));
    console.table(results);
    if (results.some(result => result.berhasil !== `${turns}/${turns}`)) process.exitCode = 1;
  }
}
