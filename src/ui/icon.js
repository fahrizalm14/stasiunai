// Canvas-rendered 256px app icon (train station theme) and safe inline SVG brand mark.

/**
 * Draw the StasiunAI train-station icon onto a 256x256 canvas and return a PNG data URL.
 * @param {number} [size=256]
 * @returns {string}
 */
export function renderAppIconDataUrl(size = 256) {
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const s = size / 256;
  ctx.save();
  ctx.scale(s, s);

  // Rounded macOS-style squircle background
  const r = 56;
  ctx.beginPath();
  ctx.moveTo(r, 8);
  ctx.lineTo(256 - r, 8);
  ctx.quadraticCurveTo(248, 8, 248, r);
  ctx.lineTo(248, 256 - r);
  ctx.quadraticCurveTo(248, 248, 256 - r, 248);
  ctx.lineTo(r, 248);
  ctx.quadraticCurveTo(8, 248, 8, 256 - r);
  ctx.lineTo(8, r);
  ctx.quadraticCurveTo(8, 8, r, 8);
  ctx.closePath();

  const bg = ctx.createLinearGradient(0, 8, 256, 248);
  bg.addColorStop(0, '#D4714E');
  bg.addColorStop(1, '#9E462A');
  ctx.fillStyle = bg;
  ctx.fill();

  // Subtle architectural station arch frame
  ctx.strokeStyle = 'rgba(255, 247, 238, 0.28)';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(46, 206);
  ctx.lineTo(46, 118);
  ctx.arc(128, 118, 82, Math.PI, 0, false);
  ctx.lineTo(210, 206);
  ctx.stroke();

  // Station clock / signal beacon at apex of the arch
  ctx.fillStyle = '#FFF8F0';
  ctx.beginPath();
  ctx.arc(128, 56, 12, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#B85635';
  ctx.beginPath();
  ctx.arc(128, 56, 5, 0, Math.PI * 2);
  ctx.fill();

  // Stylized front of a modern train centered inside the station arch
  ctx.fillStyle = '#FFF8F0';
  ctx.beginPath();
  ctx.roundRect(78, 84, 100, 92, [24, 24, 14, 14]);
  ctx.fill();

  // Train windshield
  ctx.fillStyle = '#2B2420';
  ctx.beginPath();
  ctx.roundRect(92, 98, 72, 34, 10);
  ctx.fill();

  // Two crisp headlights
  ctx.fillStyle = '#D4714E';
  ctx.beginPath();
  ctx.arc(103, 154, 8, 0, Math.PI * 2);
  ctx.arc(153, 154, 8, 0, Math.PI * 2);
  ctx.fill();

  // Perspective railway tracks below the train
  ctx.strokeStyle = '#FFF8F0';
  ctx.lineCap = 'round';
  ctx.lineWidth = 8;

  // Left & right rails
  ctx.beginPath();
  ctx.moveTo(100, 184);
  ctx.lineTo(74, 222);
  ctx.moveTo(156, 184);
  ctx.lineTo(182, 222);
  ctx.stroke();

  // Cross-ties
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(92, 196);
  ctx.lineTo(164, 196);
  ctx.moveTo(83, 212);
  ctx.lineTo(173, 212);
  ctx.stroke();

  ctx.restore();
  return canvas.toDataURL('image/png');
}

/**
 * Create a small crisp SVG brand icon using safe DOM APIs (no innerHTML).
 * @param {number} [size=24]
 * @returns {SVGSVGElement}
 */
export function createBrandMarkSvg(size = 24) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 32 32');
  svg.setAttribute('aria-hidden', 'true');

  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('x', '1');
  bg.setAttribute('y', '1');
  bg.setAttribute('width', '30');
  bg.setAttribute('height', '30');
  bg.setAttribute('rx', '8');
  bg.setAttribute('fill', 'var(--brand)');
  svg.appendChild(bg);

  const body = document.createElementNS(ns, 'rect');
  body.setAttribute('x', '9');
  body.setAttribute('y', '7');
  body.setAttribute('width', '14');
  body.setAttribute('height', '13');
  body.setAttribute('rx', '3.5');
  body.setAttribute('fill', '#FFF8F0');
  svg.appendChild(body);

  const windowEl = document.createElementNS(ns, 'rect');
  windowEl.setAttribute('x', '11.2');
  windowEl.setAttribute('y', '9.2');
  windowEl.setAttribute('width', '9.6');
  windowEl.setAttribute('height', '4.8');
  windowEl.setAttribute('rx', '1.5');
  windowEl.setAttribute('fill', '#2B2420');
  svg.appendChild(windowEl);

  const leftLamp = document.createElementNS(ns, 'circle');
  leftLamp.setAttribute('cx', '12.5');
  leftLamp.setAttribute('cy', '17');
  leftLamp.setAttribute('r', '1.3');
  leftLamp.setAttribute('fill', 'var(--brand)');
  svg.appendChild(leftLamp);

  const rightLamp = document.createElementNS(ns, 'circle');
  rightLamp.setAttribute('cx', '19.5');
  rightLamp.setAttribute('cy', '17');
  rightLamp.setAttribute('r', '1.3');
  rightLamp.setAttribute('fill', 'var(--brand)');
  svg.appendChild(rightLamp);

  const tracks = document.createElementNS(ns, 'path');
  tracks.setAttribute('d', 'M12 22 L9.5 26 M20 22 L22.5 26 M11 24.2 H21');
  tracks.setAttribute('stroke', '#FFF8F0');
  tracks.setAttribute('stroke-width', '1.8');
  tracks.setAttribute('stroke-linecap', 'round');
  tracks.setAttribute('fill', 'none');
  svg.appendChild(tracks);

  return svg;
}
