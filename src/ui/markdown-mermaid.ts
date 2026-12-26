// Mermaid diagrams in chat Markdown. A fenced block labelled `mermaid` is typeset only after its closing fence
// arrived. The definition is treated as data: directives, click actions, and markup are refused before Mermaid
// sees it, Mermaid runs in strict mode, and the SVG it returns is sanitized before it enters the page.

import DOMPurify from 'dompurify';
import type { UponSanitizeAttributeHookEvent, UponSanitizeElementHookEvent } from 'dompurify';
import { field } from '../core/untrusted.js';
import { t } from '../core/i18n/index.js';
import { loadAssetOnce } from './lazy-script.js';

const MERMAID_URL = './assets/mermaid/mermaid.min.js';

const MAX_SOURCE = 20000;
const MAX_CACHED = 60;

const REFUSED: [RegExp, string][] = [
  [/%%\{/, 'markdown.mermaid_directive'],
  [/^\s*(?:click|callback|link|links)\b/im, 'markdown.mermaid_click'],
  [/javascript:|vbscript:|data:\s*text\/html/i, 'markdown.mermaid_click'],
  [/<\s*\/?\s*(?:script|iframe|object|embed|img|link|style|svg|foreignobject|form|input|a|meta|base)\b/i, 'markdown.mermaid_html'],
  [/\b(?:img|icon)\s*:\s*["'`]/i, 'markdown.mermaid_external'],
];

/** Whether the fence of a Markdown code token was closed (`raw` still ends with the closing fence). */
export function isFenceClosed(raw: string) {
  const lines = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  const open = lines[0]?.match(/^ {0,3}(`{3,}|~{3,})/);
  if (!open || lines.length < 2) return false;
  const close = lines.at(-1)?.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  return Boolean(close && close[1][0] === open[1][0] && close[1].length >= open[1].length);
}

/**
 * Check a diagram definition before it reaches Mermaid.
 * @returns A user-facing reason when the definition is refused, otherwise null.
 */
export function checkMermaidSource(source: string): string | null {
  if (!source.trim()) return t('markdown.mermaid_empty');
  if (source.length > MAX_SOURCE) return t('markdown.mermaid_too_long');
  for (const [pattern, key] of REFUSED) if (pattern.test(source)) return t(key);
  return null;
}

/** Drop external loads from CSS: `@import` rules and any `url()` that does not point at a fragment of the SVG. */
export function cleanCss(css: string) {
  return String(css ?? '')
    .replace(/@import[^;]*;?/gi, '')
    .replace(/url\(\s*(?!['"]?\s*#)[^)]*\)/gi, 'none');
}

type MermaidResult = { fragment: DocumentFragment } | { error: string };

/** The part of Mermaid used here; the library is a script asset that sets a global. */
interface MermaidLibrary {
  initialize: (config: Record<string, unknown>) => void;
  parse: (source: string) => Promise<unknown>;
  render: (id: string, source: string) => Promise<{ svg: string }>;
}

declare global {
  var mermaid: MermaidLibrary | undefined;
}

type SvgPurifier = Pick<typeof DOMPurify, 'sanitize' | 'addHook' | 'removeHook'>;

const settled: Map<string, MermaidResult> = new Map();
const inflight: Map<string, Set<() => void>> = new Map();
let queue = Promise.resolve();
let counter = 0;
let configuredTheme = '';

function currentTheme() {
  const root = globalThis.document?.documentElement;
  const dark = root?.dataset?.theme === 'dark'
    || (!root?.dataset?.theme && globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
  return dark ? 'dark' : 'neutral';
}

/**
 * Sanitize SVG text from Mermaid. Scripts, foreign objects, animation, images, and any link or style that
 * reaches outside the diagram are removed.
 */
export function sanitizeSvg(svg: string, purify: SvgPurifier = DOMPurify): DocumentFragment | null {
  if (!purify?.sanitize) return null;
  const onElement = (node: Node, data: UponSanitizeElementHookEvent) => {
    if (data.tagName === 'style') node.textContent = cleanCss(node.textContent ?? '');
  };
  const onAttribute = (_node: Element, data: UponSanitizeAttributeHookEvent) => {
    if (data.attrName === 'href' || data.attrName === 'xlink:href') {
      if (!String(data.attrValue).startsWith('#')) data.keepAttr = false;
    } else if (data.attrName === 'style') {
      data.attrValue = cleanCss(data.attrValue);
    }
  };
  purify.addHook('uponSanitizeElement', onElement);
  purify.addHook('uponSanitizeAttribute', onAttribute);
  try {
    const fragment = purify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ['foreignobject', 'script', 'set', 'animate', 'animatemotion', 'animatetransform', 'a', 'image', 'iframe'],
      FORBID_ATTR: ['onclick', 'onload', 'onerror'],
      RETURN_DOM_FRAGMENT: true,
    });
    return fragment?.childNodes?.length ? fragment : null;
  } finally {
    purify.removeHook('uponSanitizeElement', onElement);
    purify.removeHook('uponSanitizeAttribute', onAttribute);
  }
}

async function typeset(source: string, theme: string): Promise<DocumentFragment> {
  const mermaid = globalThis.mermaid;
  if (!mermaid) throw new Error(t('markdown.mermaid_unavailable'));
  if (configuredTheme !== theme) {
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', theme, htmlLabels: false, logLevel: 'fatal',
      flowchart: { htmlLabels: false }, maxTextSize: MAX_SOURCE, maxEdges: 300,
    });
    configuredTheme = theme;
  }
  await mermaid.parse(source);
  const id = `stasiunai-mermaid-${(counter += 1)}`;
  try {
    const { svg } = await mermaid.render(id, source);
    const fragment = sanitizeSvg(svg);
    if (!fragment) throw new Error(t('markdown.mermaid_unavailable'));
    return fragment;
  } finally {
    globalThis.document?.getElementById?.(`d${id}`)?.remove?.();
  }
}

function errorLine(error: unknown): string {
  const text = String((error instanceof Error ? error.message : field(error, 'message')) ?? error ?? '').split('\n').find(line => line.trim()) ?? '';
  return text.trim().slice(0, 160);
}

function remember(key: string, result: MermaidResult) {
  if (settled.size >= MAX_CACHED) settled.clear();
  settled.set(key, result);
}

/**
 * Show the diagram, or the reason it could not be drawn, inside a closed Mermaid block.
 * @param block `.code-block.is-mermaid`
 */
function present(block: Element, result: MermaidResult) {
  const stage = block.querySelector('.embed-stage');
  if (!stage) return;
  const source = block.querySelector('.code-source');
  if ('fragment' in result) {
    const figure = document.createElement('div');
    figure.className = 'diagram';
    figure.setAttribute('role', 'img');
    figure.setAttribute('aria-label', t('markdown.mermaid_label'));
    figure.appendChild(result.fragment.cloneNode(true));
    stage.replaceChildren(figure);
    block.classList.add('is-rendered');
    block.classList.remove('is-failed');
    source?.setAttribute('hidden', '');
    return;
  }
  const note = document.createElement('p');
  note.className = 'embed-error';
  note.setAttribute('role', 'status');
  note.textContent = result.error;
  stage.replaceChildren(note);
  block.classList.add('is-failed');
  block.classList.remove('is-rendered');
  source?.removeAttribute('hidden');
}

/**
 * Typeset every closed Mermaid block under `root`. Results are cached by definition, so the same diagram is
 * not drawn again while the rest of the answer keeps streaming. Blocks still waiting stay readable as code.
 */
export function renderMermaidEmbeds(root: ParentNode, { onSettled }: { onSettled?: () => void } = {}) {
  const theme = currentTheme();
  for (const block of root.querySelectorAll('.is-mermaid')) {
    const classes = String(block.className).split(/\s+/);
    if (classes.includes('is-rendered') || classes.includes('is-failed')) continue;
    const source = block.querySelector('code')?.textContent ?? '';
    const refusal = checkMermaidSource(source);
    if (refusal) {
      present(block, { error: refusal });
      continue;
    }
    const key = `${theme}:${source}`;
    const known = settled.get(key);
    if (known) {
      present(block, known);
      continue;
    }
    const listeners = inflight.get(key);
    if (listeners) {
      if (onSettled) listeners.add(onSettled);
      continue;
    }
    const waiting = new Set(onSettled ? [onSettled] : []);
    inflight.set(key, waiting);
    const job = queue.then(async () => {
      try {
        if (!globalThis.mermaid) await loadAssetOnce(MERMAID_URL);
        remember(key, { fragment: await typeset(source, theme) });
      } catch (error) {
        const detail = errorLine(error);
        remember(key, { error: detail ? `${t('markdown.mermaid_invalid')} ${detail}` : t('markdown.mermaid_invalid') });
      }
    }).finally(() => inflight.delete(key)).then(() => {
      for (const notify of waiting) notify();
    });
    queue = job.catch(() => {});
  }
}
