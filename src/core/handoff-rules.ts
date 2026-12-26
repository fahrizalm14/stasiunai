import { safeContextText } from './memory/secrets.js';

// Only resolve replacements stated explicitly with named values.
const replacement = /\b(?:batalkan|cancel) ([\w-]+)[.,]\s*(?:versi aktif sekarang|gunakan|use) ([\w-]+)/gi;
const directive = /(?:^\s*(?:[-*]\s+)?(?:wajib\b|harus\b|jangan\b|keputusan\b|gunakan\b|must\b|do not\b|decision\b|use\b)|\bWAJIB-[A-Z0-9-]+)/i;
const MAX_RULES = 12;
const MAX_RULE_CHARS = 240;

export interface RuleMessage {
  role: string;
  text?: string | null;
}

export function explicitUserRules(messages: readonly RuleMessage[]): string {
  const rules = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const text = safeContextText(message.text);
    let start = 0;
    for (const match of text.matchAll(replacement)) {
      const index = match.index ?? 0;
      collect(text.slice(start, index), rules);
      const cancelled = new RegExp(`^(?:(?:keputusan|decision):\\s*)?(?:gunakan|use)\\s+${match[1]}[.!]?$`, 'i');
      for (const rule of rules) {
        if (cancelled.test(rule)) rules.delete(rule);
      }
      remember(`Gunakan ${match[2]}.`, rules);
      start = index + match[0].length;
    }
    collect(text.slice(start), rules);
  }
  if (!rules.size) return '';
  return `Aturan dan keputusan eksplisit pengguna (utamakan jika berbeda dengan ringkasan):\n${[...rules].map(rule => `- ${rule}`).join('\n')}`;
}

function collect(text: string, rules: Set<string>): void {
  for (const sentence of text.split(/\n|(?<=[.!?])\s+/)) {
    const match = directive.exec(sentence);
    if (!match) continue;
    remember(sentence.slice(match.index).trim().replace(/^[-*]\s+/, '').slice(0, MAX_RULE_CHARS), rules);
  }
}

function remember(rule: string, rules: Set<string>): void {
  rules.delete(rule);
  rules.add(rule);
  if (rules.size > MAX_RULES) {
    const oldest = rules.values().next().value;
    if (oldest !== undefined) rules.delete(oldest);
  }
}
