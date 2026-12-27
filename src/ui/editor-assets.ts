import { loadAssetOnce } from './lazy-script.js';

const base = './assets/codemirror/';
export const codeMirrorCore = [
  'lib/codemirror.css', 'addon/dialog/dialog.css', 'lib/codemirror.js',
  'addon/edit/matchbrackets.js', 'addon/edit/closebrackets.js',
  'addon/selection/active-line.js', 'addon/dialog/dialog.js',
  'addon/search/searchcursor.js', 'addon/search/search.js', 'addon/mode/simple.js',
];

export const codeMirrorModeDeps: Record<string, string[]> = {
  javascript: [],
  css: [],
  xml: [],
  htmlmixed: ['xml', 'javascript', 'css'],
  markdown: ['xml'],
  python: [],
  shell: [],
  yaml: [],
  sql: [],
  go: [],
  rust: [],
  clike: [],
  php: ['htmlmixed', 'clike'],
  ruby: [],
  toml: [],
  dockerfile: [],
  swift: [],
};

export const codeMirrorModePath = (key: string) => `mode/${key}/${key}.js`;

const EXTENSION_MODES: Record<string, ReturnType<typeof modeForPath>> = {
  js: { key: 'javascript', mode: 'javascript', label: 'JavaScript' },
  mjs: { key: 'javascript', mode: 'javascript', label: 'JavaScript' },
  cjs: { key: 'javascript', mode: 'javascript', label: 'JavaScript' },
  jsx: { key: 'javascript', mode: 'javascript', label: 'JSX' },
  ts: { key: 'javascript', mode: { name: 'javascript', typescript: true }, label: 'TypeScript' },
  tsx: { key: 'javascript', mode: { name: 'javascript', typescript: true }, label: 'TSX' },
  json: { key: 'javascript', mode: { name: 'javascript', json: true }, label: 'JSON' },
  css: { key: 'css', mode: 'css', label: 'CSS' },
  scss: { key: 'css', mode: 'text/x-scss', label: 'SCSS' },
  sass: { key: 'css', mode: 'text/x-scss', label: 'Sass' },
  xml: { key: 'xml', mode: 'xml', label: 'XML' },
  svg: { key: 'xml', mode: 'xml', label: 'SVG' },
  html: { key: 'htmlmixed', mode: 'htmlmixed', label: 'HTML' },
  htm: { key: 'htmlmixed', mode: 'htmlmixed', label: 'HTML' },
  md: { key: 'markdown', mode: 'markdown', label: 'Markdown' },
  markdown: { key: 'markdown', mode: 'markdown', label: 'Markdown' },
  py: { key: 'python', mode: 'python', label: 'Python' },
  pyw: { key: 'python', mode: 'python', label: 'Python' },
  sh: { key: 'shell', mode: 'shell', label: 'Shell' },
  bash: { key: 'shell', mode: 'shell', label: 'Bash' },
  zsh: { key: 'shell', mode: 'shell', label: 'Zsh' },
  yml: { key: 'yaml', mode: 'yaml', label: 'YAML' },
  yaml: { key: 'yaml', mode: 'yaml', label: 'YAML' },
  sql: { key: 'sql', mode: 'text/x-sql', label: 'SQL' },
  go: { key: 'go', mode: 'go', label: 'Go' },
  rs: { key: 'rust', mode: 'rust', label: 'Rust' },
  c: { key: 'clike', mode: 'text/x-csrc', label: 'C' },
  h: { key: 'clike', mode: 'text/x-csrc', label: 'C Header' },
  cpp: { key: 'clike', mode: 'text/x-c++src', label: 'C++' },
  cc: { key: 'clike', mode: 'text/x-c++src', label: 'C++' },
  cxx: { key: 'clike', mode: 'text/x-c++src', label: 'C++' },
  hpp: { key: 'clike', mode: 'text/x-c++src', label: 'C++ Header' },
  java: { key: 'clike', mode: 'text/x-java', label: 'Java' },
  kt: { key: 'clike', mode: 'text/x-kotlin', label: 'Kotlin' },
  kts: { key: 'clike', mode: 'text/x-kotlin', label: 'Kotlin' },
  cs: { key: 'clike', mode: 'text/x-csharp', label: 'C#' },
  php: { key: 'php', mode: 'php', label: 'PHP' },
  rb: { key: 'ruby', mode: 'ruby', label: 'Ruby' },
  toml: { key: 'toml', mode: 'toml', label: 'TOML' },
  swift: { key: 'swift', mode: 'swift', label: 'Swift' },
};

const FILENAME_MODES: Record<string, ReturnType<typeof modeForPath>> = {
  dockerfile: { key: 'dockerfile', mode: 'dockerfile', label: 'Dockerfile' },
  makefile: { key: 'shell', mode: 'shell', label: 'Makefile' },
  '.gitignore': { key: 'shell', mode: 'shell', label: 'Gitignore' },
  '.worktreeinclude': { key: 'shell', mode: 'shell', label: 'Ignore' },
};

/** Determine the CodeMirror mode descriptor and human-readable label for a file path. */
export function modeForPath(filePath: string): { key: string | null, mode: string | { name: string, json?: boolean, typescript?: boolean } | null, label: string } {
  const base = String(filePath || '').split('/').at(-1)?.toLowerCase() ?? '';
  if (Object.hasOwn(FILENAME_MODES, base)) return FILENAME_MODES[base];
  const dot = base.lastIndexOf('.');
  if (dot > 0) {
    const ext = base.slice(dot + 1);
    if (Object.hasOwn(EXTENSION_MODES, ext)) return EXTENSION_MODES[ext];
  }
  return { key: null, mode: null, label: 'Plain Text' };
}

let corePromise: Promise<CodeMirrorFactory> | null = null;
/** Lazily load CodeMirror 5 core CSS, script, and essential addons. */
export function loadCodeMirrorCore(): Promise<CodeMirrorFactory> {
  if (corePromise) return corePromise;
  corePromise = (async () => {
    for (const path of codeMirrorCore) await loadAssetOnce(base + path);
    const factory: unknown = typeof window === 'undefined' ? undefined : (window as Window & { CodeMirror?: unknown }).CodeMirror;
    if (typeof factory !== 'function') {
      throw new Error('CodeMirror tidak tersedia setelah dimuat.');
    }
    return factory as CodeMirrorFactory;
  })().catch(err => {
    corePromise = null;
    throw err;
  });
  return corePromise;
}

/** Lazily load a CodeMirror 5 syntax mode and any prerequisite modes in dependency order. */
export async function loadCodeMirrorMode(modeKey: string | null): Promise<void> {
  if (!modeKey || !Object.hasOwn(codeMirrorModeDeps, modeKey)) return;
  for (const dep of codeMirrorModeDeps[modeKey]) await loadCodeMirrorMode(dep);
  await loadAssetOnce(base + codeMirrorModePath(modeKey));
}

// Only the CodeMirror 5 surface and addons used by the workspace editor.
type Cursor = { line: number, ch: number };
export type CodeMirrorDoc = { getValue?: () => string, setValue?: (text: string) => void };
/** One token from CodeMirror's lexer for a single line; `type` is the CM 5 style class list or null. */
export type CodeMirrorLineToken = { start: number, end: number, string: string, type: string | null };
export interface CodeMirrorMarker { clear(): void }
export interface CodeMirrorEditor {
  getValue(): string;
  setValue?(text: string): void;
  getCursor?(): Cursor;
  setCursor?(cursor: Cursor): void;
  getScrollInfo?(): { left: number, top: number, clientHeight?: number };
  scrollTo?(left: number, top: number): void;
  getDoc?(): CodeMirrorDoc;
  swapDoc?(doc: CodeMirrorDoc): void;
  clearHistory?(): void;
  setOption?(key: 'mode' | 'lineWrapping' | 'readOnly', value: ReturnType<typeof modeForPath>['mode'] | boolean): void;
  on?(event: 'change' | 'cursorActivity' | 'scroll', listener: (editor?: CodeMirrorEditor, change?: { from: Cursor }) => void): void;
  operation?(run: () => void): void;
  focus?(): void;
  refresh?(): void;
  somethingSelected?(): boolean;
  indentSelection?(direction: 'add' | 'subtract'): void;
  replaceSelection?(text: string, direction: 'end'): void;
  lineCount?(): number;
  getLine?(line: number): string;
  getLineTokens?(line: number): CodeMirrorLineToken[];
  lineAtHeight?(height: number, mode: 'local'): number;
  markText?(from: Cursor, to: Cursor, options: { className: string }): CodeMirrorMarker;
}

export interface CodeMirrorFactory {
  (host: HTMLElement, options: {
    value: string, lineNumbers: boolean, styleActiveLine: boolean, matchBrackets: boolean,
    autoCloseBrackets: boolean, indentUnit: number, tabSize: number, indentWithTabs: boolean,
    lineWrapping: boolean, readOnly: boolean, extraKeys: Record<string, (editor: CodeMirrorEditor) => void>,
  }): CodeMirrorEditor;
  Doc?(text: string, mode: null): CodeMirrorDoc;
}
