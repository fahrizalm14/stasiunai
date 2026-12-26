import { expect, test } from 'bun:test';
import { realpath } from 'node:fs/promises';
import { APP_NOTE } from '../../src/core/memory/prefix.js';
import { collectReportedArtifacts } from '../../src/core/artifacts.js';
import { readPlanBlocks } from '../../src/core/plans.js';
import { startAgentTurn } from '../../src/ui/agents.js';
import type { AgentId } from '../../src/core/types.js';
import { createNodePlatform } from '../../src/platform/node.js';
import { inTemp } from '../temp.js';

const models: Record<AgentId, string> = { claude: 'haiku', codex: 'gpt-6.2-sol', agy: 'gemini-4-neon-low' };

for (const [agent, model] of Object.entries(models) as Array<[AgentId, string]>) {
  test.skipIf(process.env.STASIUN_LIVE !== '1')(`${agent} delivers a plan and a project artifact`, () => inTemp(async path => {
    const cwd = await realpath(path);
    const artifact = `${cwd}/uji-panel.md`;
    const platform = createNodePlatform();
    const events = [];
    for await (const event of startAgentTurn(platform, agent, {
      cwd, model, effort: 'low', permission: 'workspace-write', signal: AbortSignal.timeout(80_000),
      prompt: `${APP_NOTE}\n\nIni uji lokal. Buat rencana dua langkah: membuat dokumen dan memeriksa dokumen. `
        + `Gunakan alat todo bawaan bila tersedia. Buat hanya file ${artifact} berisi "Uji StasiunAI". `
        + `Laporkan path dengan format Artefak. Untuk uji ini, sertakan juga blok stasiunai-plan dalam jawaban akhir, `
        + 'dengan dua item yang sudah selesai. Contoh format:\n```stasiunai-plan\n- [x] Buat dokumen\n- [x] Periksa dokumen\n```',
    })) events.push(event);
    const error = events.find(event => event.type === 'error');
    if (error) throw new Error(error.message);
    expect(events.at(-1)).toEqual({ type: 'done', status: 'success' });
    const answer = events.filter(event => event.type === 'text').map(event => event.delta).join('');
    const nativePlan = events.some(event => event.type === 'step' && event.kind === 'plan');
    if (!nativePlan && !readPlanBlocks(answer).todos?.length) {
      throw new Error(`Format rencana tidak diterima. Jawaban uji: ${answer.slice(0, 700)}`);
    }
    expect(await platform.fs.readText(artifact)).toContain('Uji StasiunAI');
    expect((await collectReportedArtifacts(platform, answer, { cwd, home: await platform.fs.home() }))
      .map(item => item.path)).toContain(artifact);
  }), 90_000);
}
