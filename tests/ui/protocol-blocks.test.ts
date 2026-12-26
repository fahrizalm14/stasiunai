// Contract for every `stasiunai-*` block: it must be recognized when complete, never leak while
// streaming, and stay inert when quoted as an example. A new block kind belongs in BLOCKS.
import { expect, test } from 'bun:test';
import { parseMemoryRequest, readChatAction, readSkillBlock } from '../../src/core/chat-actions.js';
import { PLAN_PERMISSION_INSTRUCTION, planPermissionKind } from '../../src/core/permission-block.js';
import { readPlanBlocks } from '../../src/core/plans.js';
import { readQuestion } from '../../src/core/questions.js';
import { createMessageNode } from '../../src/ui/message-node.js';
import { requireItem, withDOM } from './dom-fixture.js';
import { chatMessage } from './partial-fixtures.js';

const fence = (kind: string, body: string, marker = '```'): string => `${marker}stasiunai-${kind}\n${body}\n${marker}`;
const INTRO = 'Kalimat pembuka.';

/** Markdown lives in shadow roots, which `textContent` does not reach. */
function renderedText(el: Element): string {
  const own = el.shadowRoot?.querySelector('.plain-fallback')?.textContent ?? '';
  return [own, el.children?.length ? '' : el.textContent, ...Array.from(el.children ?? []).map(renderedText)].join('\n');
}

interface BlockSpec {
  kind: string;
  body: string;
  read: (text: string) => unknown;
}

/** `body` carries SENTINEL where possible, so a leaked body is detected even without its header. */
const BLOCKS: BlockSpec[] = [
  { kind: 'plan', body: '- [~] SENTINEL langkah', read: text => readPlanBlocks(text).todos ?? null },
  { kind: 'question', body: 'SENTINEL lanjut?\n- Ya\n- Tidak', read: readQuestion },
  { kind: 'memory', body: '{"action":"add","scope":"session","text":"SENTINEL"}',
    read: text => readChatAction(text) },
  { kind: 'plan-document', body: '# SENTINEL', read: text => readChatAction(text) },
  { kind: 'skill', body: '{"name":"SENTINEL"}', read: readSkillBlock },
  { kind: 'permission', body: 'network', read: planPermissionKind },
];

for (const { kind, body, read } of BLOCKS) {
  const block = fence(kind, body);
  const answer = `${INTRO}\n\n${block}`;

  test(`stasiunai-${kind}: complete block is recognized, also with CRLF and a trailing newline`, () => {
    for (const text of [answer, `${answer}\n`, answer.replaceAll('\n', '\r\n')]) {
      expect(read(text)).toBeTruthy();
    }
  });

  test(`stasiunai-${kind}: never shows up at any point of the stream`, () => withDOM(root => {
    const message = { id: 'm1', role: 'assistant' as const, agent: 'claude' as const, status: 'streaming' as const, steps: [] };
    const leaks: string[] = [];
    for (let end = INTRO.length; end <= answer.length; end += 1) {
      // A fresh node per prefix paints synchronously; updates to one node are throttled.
      const node = createMessageNode(chatMessage({ ...message, text: answer.slice(0, end) }), { onRetry: () => {} });
      root.replaceChildren(node.el);
      const shown = renderedText(node.el);
      node.cleanup?.();
      expect(shown).toContain(INTRO);
      if (/stasiunai|SENTINEL/.test(shown)) leaks.push(answer.slice(INTRO.length, end));
    }
    expect(leaks).toEqual([]);
  }), 20_000);

  test(`stasiunai-${kind}: an example inside an outer fence is ignored`, () => {
    for (const outer of ['````', '~~~~']) {
      expect(read(`Contoh:\n\n${outer}markdown\n${block}\n${outer}`)).toBeFalsy();
    }
  });
}

test('control blocks followed by a plan update are still recognized', () => {
  const plan = fence('plan', '- [x] Selesai');
  for (const { kind, body, read } of BLOCKS) {
    if (kind !== 'plan') expect({ kind, found: Boolean(read(`${fence(kind, body)}\n\n${plan}`)) })
      .toEqual({ kind, found: true });
  }
});

test('the examples taught to agents still parse', () => {
  expect(planPermissionKind(PLAN_PERMISSION_INSTRUCTION)).toBe('auto');
  const memory = requireItem(BLOCKS, item => item.kind === 'memory', 'memory block');
  expect(parseMemoryRequest(memory.body)).toEqual({ action: 'add', scope: 'session', text: 'SENTINEL' });
});

test('plan and question glued to text or after another control block stay recognized', () => {
  const plan = fence('plan', '- [x] Selesai');
  const question = fence('question', 'Lanjut?\n- Ya\n- Tidak');
  for (const text of [`Teks.${plan}\n\n${question}`, `${plan}${plan}\n\n${question}`,
    `${plan}Lanjut.\n\n${question}`, `\x60\x60\x60js\nx\n\x60\x60\x60\n\n${question}`]) {
    expect({ text, found: Boolean(readQuestion(text)) }).toEqual({ text, found: true });
  }
  expect(readPlanBlocks(`\x60\x60\x60markdown\n${plan}`).ranges).toEqual([]);
});
