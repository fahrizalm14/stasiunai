// Syntax colour for code shown as tool output: file reads (Claude Read, agy view_file) and shell
// commands that print files (cat/sed/head/tail/nl) or search them (grep/rg "path:line:code").
// Line prefixes (numbers, grep paths) stay muted; only the code part is highlighted.
import { highlightInto, languageForPath } from './step-views.js';

const READERS = /^(?:cat|sed|head|tail|nl|bat|less|more|awk)$/;
const SEARCHERS = /^(?:grep|egrep|rg|ag|git\s+grep)$/;
const FILE_TOKEN = /(?:^|[\s'"=])((?:[\w.@~-]+\/)*[\w@-][\w.@-]*\.[A-Za-z0-9]+)(?=$|[\s'";|)])/g;
const MAX_LINES = 600;
// "  12→code" (Claude Read), "    12\tcode" (cat -n), "12:code" / "12-code" (grep -n on one file).
const NUMBER_PREFIX = /^(\s*\d+(?:→|\t|:|-))(.*)$/;
// "src/a.js:12:code", "src/a.js-12-code" (grep context lines) or "src/a.js:code".
const PATH_PREFIX = /^((?:[\w.@~-]+\/)*[\w@-][\w.@-]*\.[A-Za-z0-9]+)([:-])(?:(\d+)([:-]))?(.*)$/;

export interface OutputMode {
  language: string;
  search: boolean;
}

/**
 * How a command's output should be coloured, from the command line alone.
 * @param command
 */
export function outputMode(command: string | null | undefined): OutputMode | null {
  const segments = String(command ?? '').split(/&&|\|\||;|\n/).map(part => part.trim()).filter(Boolean)
    .filter(part => !/^(?:cd|echo|printf|export|set)\b/.test(part));
  if (!segments.length) return null;
  const languages = new Set<string>();
  let search = false;
  for (const segment of segments) {
    const head = segment.split('|')[0].trim();
    const word = /^git\s+grep\b/.test(head) ? 'git grep' : head.split(/\s+/)[0].replace(/^.*\//, '');
    if (SEARCHERS.test(word)) search = true;
    else if (!READERS.test(word)) return null;
    for (const match of head.matchAll(FILE_TOKEN)) {
      const language = languageForPath(match[1]);
      if (language) languages.add(language);
    }
  }
  const language = languages.size === 1 ? [...languages][0] : '';
  return search || language ? { language, search } : null;
}

/**
 * Render output into el: coloured when a language is known, plain text otherwise.
 * textContent always equals the original text.
 * @param el
 * @param text
 * @param mode
 */
export function renderCodeOutput(el: HTMLElement, text: string, mode: OutputMode | null): void {
  const lines = text.split('\n');
  if (!mode || !text || lines.length > MAX_LINES) {
    el.textContent = text;
    return;
  }
  const numbered = mode.language && lines.filter(line => NUMBER_PREFIX.test(line)).length >= lines.length * 0.6;
  if (!mode.search && !numbered) {
    highlightInto(el, text, mode.language);
    return;
  }
  const nodes: Node[] = [];
  lines.forEach((line, index) => {
    if (index) {
      const newline = document.createElement('span');
      newline.textContent = '\n';
      nodes.push(newline);
    }
    let prefix = '';
    let code = line;
    let language = mode.language;
    const path = mode.search ? PATH_PREFIX.exec(line) : null;
    const number = !path && mode.language ? NUMBER_PREFIX.exec(line) : null;
    if (path && languageForPath(path[1])) {
      language = languageForPath(path[1]);
      prefix = line.slice(0, line.length - path[5].length);
      code = path[5];
    } else if (number) {
      prefix = number[1];
      code = number[2];
    }
    if (prefix) {
      const gutter = document.createElement('span');
      gutter.className = 'step-code-gutter';
      gutter.textContent = prefix;
      nodes.push(gutter);
    }
    const span = document.createElement('span');
    highlightInto(span, code, language);
    nodes.push(span);
  });
  el.replaceChildren(...nodes);
}
