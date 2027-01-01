// Styles for the isolated Shadow DOM of the chat Markdown view.

export const SHADOW_STYLES = `
:host {
  display: block;
  color: var(--text-primary, #111214);
  font-family: var(--font-sans, "Inter", "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  font-size: var(--markdown-font-size, 14px);
  font-weight: var(--weight-regular, 400);
  line-height: var(--markdown-line-height, 1.65);
  overflow-wrap: anywhere;
  min-width: 0;
  max-width: 100%;
}
p { margin: 0 0 0.75em; }
p:last-child { margin-bottom: 0; }
h1, h2, h3, h4, h5, h6 {
  margin: 1.1em 0 0.45em;
  line-height: 1.3;
  font-weight: var(--weight-medium, 500);
  letter-spacing: -0.01em;
  scroll-margin-block-start: var(--markdown-heading-offset, 0);
}
:is(h1, h2, h3, h4, h5, h6):first-child { margin-top: 0; }
h1 { font-size: var(--markdown-h1, 1.25rem); }
h2 { font-size: var(--markdown-h2, 1.12rem); }
h3 { font-size: var(--markdown-h3, 1.02rem); }
h1 { padding-bottom: var(--markdown-h1-rule, 0); border-bottom: var(--markdown-h1-border, 0); }
h4, h5, h6 { font-size: 14px; }
strong { font-weight: var(--weight-strong, 600); }
ul, ol { margin: 0 0 0.75em; padding-left: 1.4em; }
li { margin: 0.25em 0; }
li:has(> .md-check) { list-style: none; margin-left: -1.2em; }
.md-check { margin-inline-end: 0.45em; color: var(--accent); }
.md-image:not([title*=":"]) { display: block; min-block-size: 160px; }
.md-image { color: var(--text-secondary); font-style: italic; }
.md-image::before { content: "🖼 "; font-style: normal; }
.md-link-local { border-bottom: 1px dotted var(--text-muted, #6b6f76); }
.md-link-local[role="link"] { color: var(--accent, #1a73e8); border-bottom-color: currentColor; cursor: pointer; }
.md-link-local[role="link"]:hover { border-bottom-style: solid; }
code.md-link-local { border-bottom: 0; }
code.md-link-local[role="link"]:hover { text-decoration: underline; }
.md-link-local[role="link"]:focus-visible { outline: 2px solid var(--accent, #1a73e8); outline-offset: 2px; border-radius: 2px; }
img.md-img { display: block; max-width: 100%; max-height: 480px; object-fit: contain; height: auto; margin: 0.8em 0; border-radius: 8px; border: 1px solid var(--border-subtle, rgba(0,0,0,0.08)); }
blockquote {
  margin: 0.75em 0;
  padding: 0.35em 0.9em;
  border-left: 3px solid var(--accent, #1a73e8);
  color: var(--text-secondary, #3c3f44);
  background: var(--surface-subtle, #f4f5f7);
  border-radius: 0 6px 6px 0;
}
blockquote p:last-child { margin-bottom: 0; }
hr {
  border: 0;
  border-top: 1px solid var(--border-divider, #e6e8eb);
  margin: 1em 0;
}
a {
  color: var(--accent, #1a73e8);
  text-decoration: underline;
  text-underline-offset: 2px;
}
code {
  font-family: var(--font-code);
  font-size: var(--code-font-size);
  font-variant-ligatures: var(--code-ligatures);
  background: var(--code-inline-bg);
  padding: 0.14em 0.38em;
  border-radius: 5px;
}
.code-block {
  margin: 0.8em 0;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  background: var(--code-bg);
  color: var(--code-fg);
  overflow: hidden;
  min-width: 0;
  max-width: 100%;
}
.code-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.35rem 0.75rem;
  font-size: 12px;
  color: var(--text-muted, #6b6f76);
  border-bottom: 1px solid var(--border-divider, #e6e8eb);
}
.copy-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--border-subtle, rgba(0, 0, 0, 0.08));
  background: transparent;
  color: var(--text-secondary, #3c3f44);
  border-radius: 6px;
  cursor: pointer;
}
.copy-btn:hover, .copy-btn:focus-visible {
  background: var(--surface-hover, #eef0f2);
  color: var(--text-primary, #111214);
}
.copy-btn[data-result="success"] { color: var(--accent, #1a73e8); }
.copy-btn[data-result="error"] { color: var(--danger, #c5221f); }
.copy-btn .ui-icon { display: none; }
.copy-btn:not([data-result="success"]):not([data-result="error"]) .copy-icon-idle,
.copy-btn[data-result="success"] .copy-icon-success,
.copy-btn[data-result="error"] .copy-icon-error { display: block; }
pre {
  margin: 0;
  padding: 0.85rem 1rem;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  overflow-wrap: normal;
  tab-size: 2;
  box-sizing: border-box;
  max-width: 100%;
}
pre code {
  background: transparent;
  padding: 0;
  font-size: var(--code-font-size);
  line-height: var(--code-line-height);
  font-variant-ligatures: var(--code-ligatures);
}
.table-scroll { margin: 0; overflow-x: auto; overscroll-behavior-x: contain; }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
}
th, td {
  overflow-wrap: normal;
  word-break: normal;
  text-align: left;
  padding: 0.45rem 0.65rem;
  border-bottom: 1px solid var(--border-divider, #e6e8eb);
}
th { font-weight: var(--weight-medium, 500); color: var(--text-primary, #111214); background: var(--surface-subtle); }
[align="center"] { text-align: center; }
[align="right"] { text-align: right; }
tbody tr:nth-child(even) { background: var(--surface-subtle); }
.hljs-keyword, .hljs-selector-tag { color: var(--code-keyword); }
.hljs-meta { color: var(--code-meta); }
.hljs-string, .hljs-addition { color: var(--code-string); }
.hljs-regexp { color: var(--code-regexp); }
.hljs-number, .hljs-literal { color: var(--code-number); }
.hljs-attr { color: var(--code-attribute); }
.hljs-built_in { color: var(--code-builtin); }
.hljs-title, .hljs-function > .hljs-title { color: var(--code-function); }
.hljs-title.class_, .hljs-type { color: var(--code-type); }
.hljs-variable, .hljs-template-variable { color: var(--code-variable); }
.hljs-operator { color: var(--code-operator); }
.hljs-tag, .hljs-name { color: var(--code-tag); }
.hljs-comment { color: var(--code-comment); font-style: italic; }
.hljs-deletion { color: var(--danger); }
.plain-fallback {
  white-space: pre-wrap;
  margin: 0;
  font-family: inherit;
}
details {
  margin: 0.75em 0;
  border: 1px solid var(--border-divider, #e6e8eb);
  border-radius: var(--radius-sm, 6px);
  padding: 0 0.75rem;
}
details[open] {
  padding-bottom: 0.65rem;
}
:where(button, summary) {
  -webkit-user-select: none;
  user-select: none;
}
summary {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  min-height: 36px;
  padding: 0.45rem 0;
  color: var(--text-secondary, #3c3f44);
  font-weight: var(--weight-medium, 500);
  cursor: pointer;
  list-style: none;
}
summary::-webkit-details-marker { display: none; }
summary::before {
  content: '›';
  color: var(--text-muted, #6b6f76);
  transition: transform 120ms ease;
}
details[open] > summary::before { transform: rotate(90deg); }
summary:hover { color: var(--text-primary, #111214); }
summary:focus-visible { outline: 2px solid var(--accent, #1a73e8); outline-offset: 2px; }
@media (pointer: coarse) {
  summary { min-height: 44px; }
}
@media (prefers-reduced-motion: reduce) {
  summary::before { transition: none; }
}

[hidden] { display: none !important; }
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.code-actions { display: flex; align-items: center; gap: 0.25rem; }
.fold-btn, .table-copy-btn {
  appearance: none;
  min-height: 32px;
  padding: 0 0.55rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary, #3c3f44);
  font: inherit;
  font-size: 12px;
  font-weight: var(--weight-medium, 500);
  cursor: pointer;
}
.fold-btn:hover, .table-copy-btn:hover { color: var(--text-primary, #111214); text-decoration: underline; text-underline-offset: 3px; }
.fold-btn:focus-visible, .table-copy-btn:focus-visible, .copy-btn:focus-visible {
  outline: 2px solid var(--text-secondary, #3c3f44);
  outline-offset: 2px;
}
.code-block.is-folded .code-body { display: none; }
.code-block.is-folded .code-header { border-bottom: 0; }
.code-source { display: grid; grid-template-columns: auto minmax(0, 1fr); min-width: 0; }
.code-gutter {
  box-sizing: border-box;
  padding: 0.85rem 0.6rem 0.85rem 0.85rem;
  text-align: right;
  white-space: pre;
  user-select: none;
  -webkit-user-select: none;
  color: var(--text-muted, #6b6f76);
  border-right: 1px solid var(--border-divider);
  color: var(--code-gutter);
  font-family: var(--font-code);
  font-size: var(--code-font-size);
  line-height: var(--code-line-height);
  font-variant-numeric: tabular-nums;
}
.table-block { margin: 0.8em 0; }
.table-tools { display: flex; justify-content: flex-end; margin-bottom: 0.15rem; }
.callout {
  margin: 0.75em 0;
  padding: 0.6rem 0.85rem;
  border: 1px solid var(--border-divider, #e6e8eb);
  border-radius: 8px;
  background: var(--surface-subtle, #f4f5f7);
}
.callout-title {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  margin: 0 0 0.35em;
  font-weight: var(--weight-strong, 600);
}
.callout-icon { display: inline-flex; flex: none; }
.callout-body > :last-child { margin-bottom: 0; }
.embed-stage { padding: 0.75rem 1rem; min-width: 0; }
.embed-pending, .embed-error { margin: 0; font-size: 13px; color: var(--text-secondary, #3c3f44); }
.embed-error { font-weight: var(--weight-medium, 500); padding: 0.5rem 1rem 0; }
.code-block.is-failed .embed-stage { padding: 0; }
.diagram { overflow-x: auto; overscroll-behavior-x: contain; text-align: center; }
.diagram svg { max-width: 100%; height: auto; }
.math:not(.is-rendered) { font-family: var(--font-code); font-size: 0.9em; white-space: pre-wrap; }
.math-display { display: block; margin: 0.75em 0; overflow-x: auto; text-align: center; }
.math.is-rendered math { font-size: 1.08em; }
.math-display.is-rendered math { display: block math; }
@media (pointer: coarse) {
  .fold-btn, .table-copy-btn { min-height: 44px; }
}
`;
