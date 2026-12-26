// Render supported spreadsheet charts (column, bar, line, area, pie, doughnut, scatter)
// as SVG from live series values. Built with createElementNS; labels use textContent.

const SVG = 'http://www.w3.org/2000/svg';
const COLORS = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#264478', '#9E480E'];
const W = 420;
const H = 240;
const PAD = { l: 44, r: 12, t: 12, b: 36 };

function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string|number> = {}, text?: string) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text !== undefined) n.textContent = text;
  return n;
}

function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return Math.ceil(v / p) * p;
}

function axisFrame(svg: SVGSVGElement, min: number, max: number) {
  const plotH = H - PAD.t - PAD.b;
  for (let i = 0; i <= 4; i += 1) {
    const value = min + ((max - min) * i) / 4;
    const y = PAD.t + plotH - (plotH * i) / 4;
    svg.appendChild(node('line', { x1: PAD.l, x2: W - PAD.r, y1: y, y2: y, class: 'doc-chart-grid' }));
    svg.appendChild(node('text', { x: PAD.l - 6, y: y + 4, 'text-anchor': 'end', class: 'doc-chart-tick' }, Number(value.toPrecision(4)).toString()));
  }
}

type ChartSeries = Parameters<typeof renderChart>[0]['series'];

function cartesian(svg: SVGSVGElement, type: string, series: ChartSeries) {
  const cats = series[0]?.cats?.length ? series[0].cats : (series[0]?.vals || []).map((_, i) => String(i + 1));
  const all = series.flatMap(s => s.vals.filter(v => typeof v === 'number'));
  const min = Math.min(0, ...all);
  const max = niceMax(Math.max(0, ...all));
  axisFrame(svg, min, max);
  const plotW = W - PAD.l - PAD.r;
  const plotH = H - PAD.t - PAD.b;
  const yOf = (v: number) => PAD.t + plotH - ((v - min) / (max - min || 1)) * plotH;
  const n = Math.max(cats.length, 1);
  const band = plotW / n;
  cats.forEach((cat, i) => {
    svg.appendChild(node('text', { x: PAD.l + band * (i + 0.5), y: H - PAD.b + 16, 'text-anchor': 'middle', class: 'doc-chart-tick' }, String(cat).slice(0, 12)));
  });
  series.forEach((s, si) => {
    const color = COLORS[si % COLORS.length];
    if (type === 'column') {
      const bw = (band * 0.7) / series.length;
      s.vals.forEach((v, i) => {
        if (typeof v !== 'number') return;
        const x = PAD.l + band * i + band * 0.15 + bw * si;
        const y0 = yOf(0);
        const y1 = yOf(v);
        svg.appendChild(node('rect', { x, y: Math.min(y0, y1), width: Math.max(bw - 2, 1), height: Math.abs(y0 - y1), fill: color }));
      });
      return;
    }
    const pts = s.vals.map<[number, number]|null>((v, i) => (typeof v === 'number' ? [PAD.l + band * (i + 0.5), yOf(v)] : null)).filter(point => point !== null);
    if (!pts.length) return;
    const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    if (type === 'area') {
      const base = yOf(Math.max(min, 0)).toFixed(1);
      svg.appendChild(node('path', { d: `${d} L${pts[pts.length - 1][0].toFixed(1)},${base} L${pts[0][0].toFixed(1)},${base} Z`, fill: color, 'fill-opacity': 0.35, stroke: color }));
    } else if (type === 'line') {
      svg.appendChild(node('path', { d, fill: 'none', stroke: color, 'stroke-width': 2 }));
    }
    for (const [x, y] of pts) svg.appendChild(node('circle', { cx: x, cy: y, r: type === 'scatter' ? 4 : 2.5, fill: color }));
  });
}

function horizontalBars(svg: SVGSVGElement, series: ChartSeries) {
  const cats = series[0]?.cats?.length ? series[0].cats : (series[0]?.vals || []).map((_, i) => String(i + 1));
  const all = series.flatMap(s => s.vals.filter(v => typeof v === 'number'));
  const max = niceMax(Math.max(0, ...all));
  const plotW = W - PAD.l - PAD.r - 30;
  const plotH = H - PAD.t - PAD.b;
  const band = plotH / Math.max(cats.length, 1);
  cats.forEach((cat, i) => svg.appendChild(node('text', { x: PAD.l + 24, y: PAD.t + band * (i + 0.5) + 4, 'text-anchor': 'end', class: 'doc-chart-tick' }, String(cat).slice(0, 10))));
  series.forEach((s, si) => {
    const bh = (band * 0.7) / series.length;
    s.vals.forEach((v, i) => {
      if (typeof v !== 'number' || v < 0) return;
      svg.appendChild(node('rect', { x: PAD.l + 30, y: PAD.t + band * i + band * 0.15 + bh * si, width: (v / max) * plotW, height: Math.max(bh - 2, 1), fill: COLORS[si % COLORS.length] }));
    });
  });
}

function pie(svg: SVGSVGElement, series: ChartSeries, hole: boolean) {
  const s = series[0];
  if (!s) return;
  const vals = s.vals.map(v => (typeof v === 'number' && v > 0 ? v : 0));
  const total = vals.reduce((a, b) => a + b, 0);
  if (!total) return;
  const cx = W / 2 - 60; const cy = H / 2; const r = 90;
  let angle = -Math.PI / 2;
  vals.forEach((v, i) => {
    if (!v) return;
    const slice = (v / total) * Math.PI * 2;
    const end = angle + slice;
    const large = slice > Math.PI ? 1 : 0;
    const p = (a: number, rad: number) => `${(cx + rad * Math.cos(a)).toFixed(1)},${(cy + rad * Math.sin(a)).toFixed(1)}`;
    const d = slice >= Math.PI * 2 - 1e-6
      ? `M${cx - r},${cy} a${r},${r} 0 1,0 ${2 * r},0 a${r},${r} 0 1,0 ${-2 * r},0`
      : `M${cx},${cy} L${p(angle, r)} A${r},${r} 0 ${large} 1 ${p(end, r)} Z`;
    svg.appendChild(node('path', { d, fill: COLORS[i % COLORS.length], stroke: 'var(--surface, #fff)' }));
    const label = s.cats[i] ?? String(i + 1);
    svg.appendChild(node('rect', { x: W - 140, y: 20 + i * 18, width: 10, height: 10, fill: COLORS[i % COLORS.length] }));
    svg.appendChild(node('text', { x: W - 124, y: 29 + i * 18, class: 'doc-chart-tick' }, `${String(label).slice(0, 14)} (${Math.round((v / total) * 100)}%)`));
    angle = end;
  });
  if (hole) svg.appendChild(node('circle', { cx, cy, r: r * 0.5, fill: 'var(--surface, #fff)' }));
}

export function renderChart(chart: { title: string, type: string|null, rawType: string, anchor: string, series: { name: string, cats: string[], vals: (number|null)[] }[] }): HTMLElement {
  const fig = document.createElement('figure');
  fig.className = 'doc-chart';
  const cap = document.createElement('figcaption');
  cap.textContent = `${chart.title || 'Grafik'}${chart.anchor ? ` · dekat sel ${chart.anchor}` : ''}`;
  fig.appendChild(cap);
  if (!chart.type) {
    const p = document.createElement('p');
    p.className = 'doc-chart-unsupported';
    p.textContent = `Jenis grafik ${chart.rawType || 'ini'} belum dapat dipratinjau. Grafik tetap dipertahankan saat menyimpan.`;
    fig.appendChild(p);
    return fig;
  }
  const svg = node('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', class: 'doc-chart-svg' });
  svg.setAttribute('aria-label', `${chart.title || 'Grafik'}: ${chart.series.map(s => `${s.name} ${s.vals.filter(v => v !== null).join(', ')}`).join('; ')}`);
  if (chart.type === 'pie' || chart.type === 'doughnut') pie(svg, chart.series, chart.type === 'doughnut');
  else if (chart.type === 'bar') horizontalBars(svg, chart.series);
  else cartesian(svg, chart.type, chart.series);
  fig.appendChild(svg);
  if (chart.series.length > 1 && chart.type !== 'pie' && chart.type !== 'doughnut') {
    const legend = document.createElement('div');
    legend.className = 'doc-chart-legend';
    chart.series.forEach((s, i) => {
      const item = document.createElement('span');
      item.style.setProperty('--swatch', COLORS[i % COLORS.length]);
      item.textContent = s.name || `Seri ${i + 1}`;
      legend.appendChild(item);
    });
    fig.appendChild(legend);
  }
  return fig;
}
