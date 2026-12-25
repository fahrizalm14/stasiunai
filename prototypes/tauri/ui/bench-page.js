// Entry for chrome.js: the same Markdown bench, with the same styles and vendor scripts, in Chrome.
import { markdownBench } from './bench.js';

const markdown = await markdownBench();
await fetch('/result', { method: 'POST', body: JSON.stringify({ userAgent: navigator.userAgent, markdown }) });
