// File-type icons for file rows: the language logo when one is bundled, otherwise a neutral file glyph.
// Logos are drawn from bundled path data with createElementNS, never from markup strings.

import { LANGUAGE_ICONS } from './language-icon-data.js';
import { createIcon } from './icons.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const EXTENSION_LANGUAGES: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', pyw: 'python', ipynb: 'jupyter',
  rs: 'rust', go: 'go', rb: 'ruby', php: 'php',
  java: 'openjdk', kt: 'kotlin', kts: 'kotlin', swift: 'swift',
  c: 'c', h: 'c', cpp: 'cplusplus', cc: 'cplusplus', cxx: 'cplusplus', hpp: 'cplusplus', hh: 'cplusplus',
  cs: 'dotnet', fs: 'fsharp', fsx: 'fsharp',
  html: 'html5', htm: 'html5', css: 'css', scss: 'sass', sass: 'sass',
  md: 'markdown', markdown: 'markdown', json: 'json', jsonl: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', xml: 'xml', svg: 'svg',
  vue: 'vuedotjs', svelte: 'svelte', dart: 'dart', lua: 'lua', pl: 'perl', pm: 'perl', r: 'r', scala: 'scala',
  ex: 'elixir', exs: 'elixir', hs: 'haskell', sh: 'gnubash', bash: 'gnubash', zsh: 'zsh',
  jl: 'julia', clj: 'clojure', cljs: 'clojure', erl: 'erlang', ml: 'ocaml', nim: 'nim', zig: 'zig',
  graphql: 'graphql', gql: 'graphql', tex: 'latex', wasm: 'webassembly', coffee: 'coffeescript',
  sol: 'solidity', vim: 'vim',
};

const NAME_LANGUAGES: Record<string, string> = { dockerfile: 'docker', '.gitignore': 'git' };

/** Office documents get a neutral letter badge instead of a Microsoft logo (logos are Microsoft's trademarks). */
const OFFICE_LETTERS: Record<string, string> = { doc: 'W', docx: 'W', xls: 'X', xlsx: 'X', ppt: 'P', pptx: 'P' };

/** Letter badge for an Office document, or '' when the file is not one. */
export function officeLetterForFile(name: string): string {
  const base = (String(name ?? '').split('/').pop() ?? '').toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = base.slice(dot + 1);
  return Object.hasOwn(OFFICE_LETTERS, ext) ? OFFICE_LETTERS[ext] : '';
}

/** Language slug for a file path or name, or '' when no logo is bundled for it. */
export function languageForFile(name: string): string {
  const base = (String(name ?? '').split('/').pop() ?? '').toLowerCase();
  if (Object.hasOwn(NAME_LANGUAGES, base)) return NAME_LANGUAGES[base];
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = base.slice(dot + 1);
  return Object.hasOwn(EXTENSION_LANGUAGES, ext) ? EXTENSION_LANGUAGES[ext] : '';
}

/**
 * Icon for a file row: the brand logo for a known language, or a neutral file glyph for any other file.
 * @param name File name or path.
 */
export function createFileIcon(name: string): HTMLSpanElement {
  const slug = languageForFile(name);
  const logo = slug && Object.hasOwn(LANGUAGE_ICONS, slug) ? LANGUAGE_ICONS[slug] : null;
  const wrap = document.createElement('span');
  wrap.setAttribute('aria-hidden', 'true');
  const letter = officeLetterForFile(name);
  if (letter) {
    wrap.className = 'file-type-icon is-office';
    wrap.dataset.lang = 'office';
    wrap.textContent = letter;
    return wrap;
  }
  if (!logo) {
    wrap.className = 'file-type-icon is-generic';
    wrap.append(createIcon('file', { size: 13, strokeWidth: 1.6 }));
    return wrap;
  }
  wrap.className = 'file-type-icon';
  wrap.dataset.lang = slug;
  wrap.title = logo.title;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('focusable', 'false');
  // Black logos would vanish on dark themes; currentColor follows the theme instead.
  const fill = logo.hex === '000000' ? 'currentColor' : `#${logo.hex}`;
  for (const d of logo.paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', fill);
    svg.appendChild(path);
  }
  wrap.append(svg);
  return wrap;
}
