import { expect, test } from 'bun:test';
import {
  enhanceCallouts, enhanceCodeFolding, enhanceTables, rowsToTsv, tableToRows,
} from '../../src/ui/markdown-enhance.js';
import { extractMath, formulaOf, renderMathEmbeds, restoreMath } from '../../src/ui/markdown-math.js';
import {
  checkMermaidSource, cleanCss, isFenceClosed, renderMermaidEmbeds, sanitizeSvg,
} from '../../src/ui/markdown-mermaid.js';
import { markdownToHtml } from '../../src/ui/markdown-renderer.js';
import { requireElement, waitFor, withDOM } from './dom-fixture.js';

test('code blocks number lines from 1 outside the code and keep fold and copy buttons in the header', () => {
  const html = markdownToHtml('```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```');
  expect(html).toContain('<div class="code-gutter" aria-hidden="true">1\n2\n3</div>');
  expect(html).toContain('class="hljs-keyword"');
  expect(html.replace(/<span class="hljs-[^"]+">|<\/span>/g, '')).toContain('<pre><code>const a = 1;\nconst b = 2;\nconst c = 3;</code></pre>');
  expect(html).toMatch(/<button type="button" class="fold-btn" aria-expanded="true">Lipat<\/button>/);
  expect(html).toContain('class="copy-btn"');
  // The gutter is a sibling of <pre>, so the copy button (it reads <code>) never sees line numbers.
  expect(html.indexOf('code-gutter')).toBeLessThan(html.indexOf('<pre>'));
  expect(html.slice(html.indexOf('<pre>'))).not.toContain('code-gutter');
});

test('callouts become labelled boxes for the five kinds; other quotes and unknown markers stay quotes', () => {
  for (const [kind, label] of [['NOTE', 'Catatan'], ['TIP', 'Tips'], ['IMPORTANT', 'Penting'], ['WARNING', 'Peringatan'], ['CAUTION', 'Awas']]) {
    const html = markdownToHtml(`> [!${kind}]\n> Isi **tebal**`);
    expect(html).toContain(`class="callout callout-${kind.toLowerCase()}"`);
    expect(html).toContain(`<strong class="callout-label">${label}</strong>`);
    expect(html).toContain('<strong>tebal</strong>');
    expect(html).not.toContain('[!');
  }
  expect(markdownToHtml('> [!note]\n> huruf kecil')).toContain('callout-note');
  expect(markdownToHtml('> kutipan biasa')).toContain('<blockquote>');
  const unknown = markdownToHtml('> [!DANGER]\n> isi');
  expect(unknown).toContain('<blockquote>');
  expect(unknown).not.toContain('callout');
  // Content keeps the escaping rules of any other text.
  const hostile = markdownToHtml('> [!TIP]\n> <img src=x onerror=alert(1)><script>bad()</script>');
  expect(hostile).not.toContain('<img');
  expect(hostile).not.toContain('<script>');
});

test('tables sit in a block whose copy button is outside the scrolling area', () => {
  const html = markdownToHtml('| Nama | Nilai |\n| --- | --- |\n| a | 1 |');
  expect(html).toContain('<div class="table-block"><div class="table-tools"><button type="button" class="table-copy-btn">Salin tabel</button></div><div class="table-scroll"><table>');
  expect(html.indexOf('table-copy-btn')).toBeLessThan(html.indexOf('table-scroll'));
});

test('TSV keeps header, row order, and column order; tabs, line breaks, and quotes are quoted', () => {
  const cells = (text: string) => ({ textContent: text });
  const table = { rows: [
    { cells: [cells('Nama'), cells('Catatan'), cells('Nilai')] },
    { cells: [cells('a\tb'), cells('baris 1\nbaris 2'), cells('3')] },
    { cells: [cells('kata "kutip"'), cells('  rapi  ')] },
  ] };
  const rows = tableToRows(table);
  expect(rows[2]).toEqual(['kata "kutip"', '  rapi  ', '']);
  expect(rowsToTsv(rows)).toBe([
    'Nama\tCatatan\tNilai',
    '"a\tb"\t"baris 1\nbaris 2"\t3',
    '"kata ""kutip"""\trapi\t',
  ].join('\n'));
  expect(rowsToTsv([['x']])).toBe('x');
});

let written = '';
let fail = false;
const clipboard = { writeText: async (text: string) => { if (fail) throw new Error('denied'); written = text; } };

test('copy table writes TSV, reports success or failure, and has a status for screen readers', () => withDOM(async root => {
  const make = () => {
    const block = document.createElement('div');
    block.className = 'table-block';
    const button = document.createElement('button');
    button.className = 'table-copy-btn';
    button.textContent = 'Salin tabel';
    const table = document.createElement('table');
    const cell = (text: string) => Object.assign(document.createElement('td'), { _text: text });
    Object.defineProperty(table, 'rows', { value: [{ cells: [cell('H1'), cell('H2')] }, { cells: [cell('1'), cell('2')] }] });
    block.append(button, table);
    root.append(block);
    enhanceTables(root);
    return button;
  };
  const ok = make();
  ok.dispatchEvent(new Event('click'));
  await waitFor(() => ok.textContent, 'Tersalin');
  expect(written).toBe('H1\tH2\n1\t2');
  expect(ok.dataset.result).toBe('success');

  fail = true;
  const bad = make();
  bad.dispatchEvent(new Event('click'));
  await waitFor(() => bad.textContent, 'Gagal menyalin');
  expect(bad.dataset.result).toBe('error');
}, { navigator: { clipboard } }));

test('folding toggles one block, exposes its state, and survives a re-render of the same content', () => withDOM(root => {
  const build = () => {
    const container = document.createElement('div');
    for (let n = 0; n < 2; n += 1) {
      const block = document.createElement('div');
      block.className = 'code-block';
      const button = document.createElement('button');
      button.className = 'fold-btn';
      block.append(button);
      container.append(block);
    }
    return container;
  };
  const folded = new Set<number>();
  const first = build();
  enhanceCodeFolding(first, folded);
  const [a, b] = first.querySelectorAll('.code-block');
  if (!a || !b) throw new Error('expected two code blocks');
  const buttonB = requireElement(b, '.fold-btn');
  expect(buttonB.getAttribute('aria-expanded')).toBe('true');
  buttonB.dispatchEvent(new Event('click'));
  expect(b.className).toContain('is-folded');
  expect(a.className).not.toContain('is-folded');
  expect(buttonB.getAttribute('aria-expanded')).toBe('false');
  expect(buttonB.textContent).toBe('Buka');
  expect(buttonB.getAttribute('aria-label')).toBe('Buka kode');

  // A streaming update rebuilds the DOM; the folded block stays folded and the other stays open.
  const second = build();
  enhanceCodeFolding(second, folded);
  const [a2, b2] = second.querySelectorAll('.code-block');
  if (!a2 || !b2) throw new Error('expected two code blocks');
  expect(b2.className).toContain('is-folded');
  expect(a2.className).not.toContain('is-folded');
  requireElement(b2, '.fold-btn').dispatchEvent(new Event('click'));
  expect(b2.className).not.toContain('is-folded');
  expect(root).toBeDefined();
}));

test('callout icons and a note role are added without relying on color', () => withDOM(() => {
  const container = document.createElement('div');
  const callout = document.createElement('div');
  callout.className = 'callout callout-warning';
  const icon = document.createElement('span');
  icon.className = 'callout-icon';
  callout.append(icon);
  container.append(callout);
  enhanceCallouts(container);
  expect(callout.getAttribute('role')).toBe('note');
  expect(icon.getAttribute('aria-hidden')).toBe('true');
  expect(icon.children.length).toBe(1);
}));

test('math: inline, display, amounts, escapes, code, and unfinished formulas', () => {
  const html = markdownToHtml('Isi $a_b + c_d$ dan $$\\frac{1}{2}$$ selesai.');
  expect(html).toContain('<span class="math math-inline">$a_b + c_d$</span>');
  expect(html).toContain('<span class="math math-display">$$\\frac{1}{2}$$</span>');
  expect(html).not.toContain('<em>');

  for (const plain of ['Harga $5 dan $10 hari ini', 'Dari $5-$10 saja', 'Biaya $10', 'Escape \\$x\\$ saja', 'Kosong $ $ ini', 'Satu $ saja']) {
    expect(markdownToHtml(plain)).not.toContain('class="math');
  }

  const code = markdownToHtml('Inline `$a$` dan\n\n```\n$$b$$\n```\n\n    $c$\n');
  expect(code).not.toContain('class="math');
  expect(code).toContain('<code>$a$</code>');

  // Streaming: an unfinished display formula or half-typed inline one stays ordinary text.
  for (const partial of ['Awal $$\\frac{1', 'Awal $$', 'Awal $x_', 'Awal $\\alpha']) {
    const out = markdownToHtml(partial);
    expect(out).not.toContain('class="math');
    expect(out).not.toContain('STASIUNMATH');
  }
  // A dollar inside a link target never injects markup.
  const link = markdownToHtml('[a](https://x.test/$p$)');
  expect(link).not.toContain('<span class="math');
});

test('math extraction and restore are reversible and never leak placeholders', () => {
  const { text, items } = extractMath('a $x$ b $$y$$ c');
  expect(items.map(item => [item.display, item.tex])).toEqual([[false, 'x'], [true, 'y']]);
  expect(text).not.toContain('$');
  expect(restoreMath(text.replace(/^/, ''), items)).toContain('math-display');
  expect(formulaOf('$$ y $$', true)).toBe('y');
  expect(formulaOf('$x$', false)).toBe('x');
  expect(extractMath('tanpa dolar')).toEqual({ text: 'tanpa dolar', items: [] });
  const source = 'Rumus $a<b$ & "q" $$x>y$$';
  const html = restoreMath(extractMath(source).text, extractMath(source).items);
  expect(html).toContain('$a&lt;b$');
  expect(html).not.toContain('<b');
});

test('every prefix of a rich answer renders without throwing or leaking internals', () => {
  const rich = [
    '# Judul', '', '> [!NOTE]', '> Catatan $a_1$', '', '| A | B |', '| - | - |', '| 1 | $x$ |', '',
    '```mermaid', 'graph TD', 'A-->B', '```', '', '$$', '\\sum_{i=1}^n i', '$$', '', 'Selesai $5 dan $6.',
  ].join('\n');
  for (let end = 0; end <= rich.length; end += 1) {
    const out = markdownToHtml(rich.slice(0, end));
    expect(out).not.toContain('STASIUNMATH');
  }
  expect(markdownToHtml(rich)).toContain('is-mermaid');
  expect(markdownToHtml(rich.slice(0, rich.indexOf('A-->B') + 5))).not.toContain('is-mermaid');
});

test('mermaid renders only after the closing fence and only for definitions that pass the checks', () => {
  expect(markdownToHtml('```mermaid\ngraph TD\nA-->B\n```')).toContain('code-block is-mermaid');
  expect(markdownToHtml('```mermaid\ngraph TD\nA-->B\n```')).toContain('Memuat diagram…');
  expect(markdownToHtml('```mermaid\ngraph TD\nA-->B')).not.toContain('is-mermaid');
  expect(markdownToHtml('```js\nA-->B\n```')).not.toContain('is-mermaid');
  expect(isFenceClosed('```mermaid\nA\n```')).toBe(true);
  expect(isFenceClosed('```mermaid\nA')).toBe(false);
  expect(isFenceClosed('````mermaid\nA\n```')).toBe(false);

  expect(checkMermaidSource('graph TD\nA-->B')).toBeNull();
  expect(checkMermaidSource('sequenceDiagram\nA->>B: hai<br/>dunia')).toBeNull();
  expect(checkMermaidSource('')).toContain('kosong');
  expect(checkMermaidSource('%%{init: {"securityLevel": "loose"}}%%\ngraph TD\nA-->B')).toContain('Direktif');
  expect(checkMermaidSource('graph TD\nA-->B\nclick A href "https://x.test"')).toContain('klik');
  expect(checkMermaidSource('graph TD\nA-->B\nclick A call run()')).toContain('klik');
  expect(checkMermaidSource('graph TD\nA["<img src=x onerror=1>"]-->B')).toContain('HTML');
  expect(checkMermaidSource('graph TD\nA["<script>x</script>"]-->B')).toContain('HTML');
  expect(checkMermaidSource('graph TD\nA@{ img: "https://x.test/a.png" }-->B')).toContain('eksternal');
  expect(checkMermaidSource('x'.repeat(30000))).toContain('panjang');
});

test('SVG from Mermaid is sanitized with a strict profile and CSS cannot load external files', () => {
  expect(cleanCss('@import url(https://x.test/a.css); .a { fill: url(#g); background: url("https://x.test/i.png") }'))
    .toBe(' .a { fill: url(#g); background: none }');
  let seen: { USE_PROFILES?: unknown; FORBID_TAGS?: string[] } | undefined;
  type AttrHook = (node: object, data: { attrName: string; attrValue: string; keepAttr: boolean }) => void;
  const hooks: [string, AttrHook][] = [];
  const purify = {
    addHook: (name: string, fn: AttrHook) => hooks.push([name, fn]),
    removeHook: (name: string) => { hooks.splice(hooks.findLastIndex(([hook]) => hook === name), 1); },
    sanitize(_svg: string, options: { USE_PROFILES?: unknown; FORBID_TAGS?: string[] }) {
      seen = options;
      const hook = hooks.find(([name]) => name === 'uponSanitizeAttribute')?.[1];
      if (!hook) throw new Error('expected uponSanitizeAttribute hook');
      const attr = { attrName: 'href', attrValue: 'https://x.test', keepAttr: true };
      hook({}, attr);
      expect(attr.keepAttr).toBe(false);
      const local = { attrName: 'xlink:href', attrValue: '#a', keepAttr: true };
      hook({}, local);
      expect(local.keepAttr).toBe(true);
      const style = { attrName: 'style', attrValue: 'fill:url(https://x.test/a)', keepAttr: true };
      hook({}, style);
      expect(style.attrValue).toBe('fill:none');
      return { childNodes: [{}] };
    },
  };
  expect(sanitizeSvg('<svg></svg>', purify as unknown as Parameters<typeof sanitizeSvg>[1])).toEqual({ childNodes: [{}] } as unknown as DocumentFragment);
  expect(hooks).toEqual([]);
  expect(seen?.USE_PROFILES).toEqual({ svg: true, svgFilters: true });
  for (const tag of ['foreignobject', 'script', 'animate', 'set', 'a', 'image']) expect(seen?.FORBID_TAGS).toContain(tag);
  expect(sanitizeSvg('<svg></svg>', null as unknown as Parameters<typeof sanitizeSvg>[1])).toBeNull();
});

test('a refused or failing diagram keeps its source readable, with a short message', () => withDOM(async root => {
  const block = (source: string, cls = 'code-block is-mermaid') => {
    const el = document.createElement('div');
    el.className = cls;
    const stage = document.createElement('div');
    stage.className = 'embed-stage';
    const body = document.createElement('div');
    body.className = 'code-source';
    body.setAttribute('hidden', '');
    const code = document.createElement('code');
    code.textContent = source;
    body.append(code);
    el.append(stage, body);
    root.append(el);
    return { el, stage, body };
  };
  const refused = block('%%{init: {}}%%\ngraph TD\nA-->B');
  renderMermaidEmbeds(root);
  expect(refused.el.className).toContain('is-failed');
  expect(requireElement(refused.stage, '.embed-error').textContent).toContain('Direktif');
  expect(refused.body.getAttribute('hidden')).toBeNull();

  // The library fails to parse: the error message is short and the source stays visible.
  globalThis.mermaid = { initialize() {}, parse: async () => { throw new Error('Parse error on line 2\nExpecting X'); }, render: async () => ({ svg: '' }) };
  const broken = block('graph TD\nA--');
  const settled = Promise.withResolvers<void>();
  renderMermaidEmbeds(root, { onSettled: () => settled.resolve() });
  await settled.promise;
  renderMermaidEmbeds(root);
  expect(broken.el.className).toContain('is-failed');
  const note = requireElement(broken.stage, '.embed-error').textContent;
  expect(note).toContain('Parse error on line 2');
  expect(note).not.toContain('Expecting');
  expect(broken.body.getAttribute('hidden')).toBeNull();
  delete globalThis.mermaid;
}));

test('a formula that fails or has no renderer keeps its original text', () => withDOM(() => {
  const node = (text: string) => {
    const el = document.createElement('span');
    el.className = 'math math-inline';
    el.textContent = text;
    const holder = document.createElement('div');
    holder.append(el);
    return { el, holder };
  };
  const bad = node('$\\frac{a$');
  const katex = { renderToString() { throw new Error('KaTeX parse error'); } };
  renderMathEmbeds(bad.holder, { katex });
  expect(bad.el.textContent).toBe('$\\frac{a$');
  expect(bad.el.className).toContain('math-error');

  // Hostile commands go to KaTeX with trust off; its output is still passed through DOMPurify.
  let options: Record<string, unknown> | undefined;
  let sanitized: { markup: string; config: { USE_PROFILES?: unknown } } | undefined;
  const good = node('$x^2$');
  const purifier = {
    sanitize(markup: string, config: { USE_PROFILES?: unknown }) {
      sanitized = { markup, config };
      return { childNodes: [{}], cloneNode: () => Object.assign(document.createElement('span'), { _text: 'x²' }) };
    },
  };
  renderMathEmbeds(good.holder, {
    purifier: purifier as unknown as NonNullable<Parameters<typeof renderMathEmbeds>[1]>['purifier'],
    katex: { renderToString(tex, opts) { options = opts; return `<span>${tex}</span>`; } },
  });
  expect(options).toMatchObject({ trust: false, throwOnError: true, output: 'mathml', displayMode: false });
  expect(sanitized?.config.USE_PROFILES).toEqual({ html: true, mathMl: true });
  expect(good.el.className).toContain('is-rendered');
}));

test('raw HTML and scripts in prose, tables, and formulas stay escaped text', () => {
  const html = markdownToHtml('<script>alert(1)</script> $<img src=x onerror=alert(1)>$\n\n| a |\n| - |\n| <b onclick=1>x</b> |');
  expect(html).not.toContain('<script>');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('<b ');
  expect(html).toContain('&lt;script&gt;');
});

test('re-running renderMathEmbeds skips already rendered formulas and concurrent Mermaid callers both settle', () => withDOM(async root => {
  const mathEl = document.createElement('span');
  mathEl.className = 'math math-inline';
  mathEl.textContent = '$a+b$';
  const mathHolder = document.createElement('div');
  mathHolder.append(mathEl);
  let calls = 0;
  const katex = { renderToString() { calls += 1; return '<math>a+b</math>'; } };
  renderMathEmbeds(mathHolder, { katex });
  renderMathEmbeds(mathHolder, { katex });
  expect(calls).toBe(1);
  expect(mathEl.className).toContain('is-rendered');
  expect(mathEl.className).not.toContain('math-error');

  const makeMermaidRoot = (source: string) => {
    const holder = document.createElement('div');
    const block = document.createElement('div');
    block.className = 'code-block is-mermaid';
    const stage = document.createElement('div');
    stage.className = 'embed-stage';
    const code = document.createElement('code');
    code.textContent = source;
    block.append(stage, code);
    holder.append(block);
    root.append(holder);
    return { holder, block };
  };
  const gate = Promise.withResolvers<void>();
  document.getElementById = () => null;
  globalThis.mermaid = {
    initialize() {},
    parse: async () => { await gate.promise; },
    render: async () => ({ svg: '<svg><g/></svg>' }),
  };
  const first = makeMermaidRoot('graph TD\nX-->Y');
  const second = makeMermaidRoot('graph TD\nX-->Y');
  const done1 = Promise.withResolvers<void>();
  const done2 = Promise.withResolvers<void>();
  renderMermaidEmbeds(first.holder, { onSettled: () => done1.resolve() });
  renderMermaidEmbeds(second.holder, { onSettled: () => done2.resolve() });
  gate.resolve();
  await Promise.all([done1.promise, done2.promise]);
  renderMermaidEmbeds(first.holder);
  renderMermaidEmbeds(second.holder);
  expect(first.block.className).toContain('is-rendered');
  expect(second.block.className).toContain('is-rendered');
  delete globalThis.mermaid;
}, {
  purifier: {
    addHook() {},
    removeHook() {},
    sanitize() {
      return { childNodes: [{}], cloneNode: () => Object.assign(document.createElement('span'), { textContent: 'a+b' }) };
    },
  },
}));
