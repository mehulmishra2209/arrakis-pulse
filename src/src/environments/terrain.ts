/** Deterministic procedural silhouettes (seeded), so the scenery is identical on every load. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Midpoint-displacement ridge line across [0, width]; returns a closed SVG path to `bottom`. */
export function ridge(seed: number, width: number, baseY: number, amp: number, roughness: number, bottom: number, steps = 7): string {
  const r = rng(seed);
  let pts = [baseY + (r() - 0.5) * amp, baseY + (r() - 0.5) * amp];
  let a = amp;
  for (let s = 0; s < steps; s++) {
    const next: number[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      next.push(pts[i], (pts[i] + pts[i + 1]) / 2 + (r() - 0.5) * a);
    }
    next.push(pts[pts.length - 1]);
    pts = next;
    a *= roughness;
  }
  const dx = width / (pts.length - 1);
  let d = `M0,${bottom} L0,${pts[0].toFixed(1)}`;
  pts.forEach((y, i) => { d += ` L${(i * dx).toFixed(1)},${y.toFixed(1)}`; });
  return `${d} L${width},${bottom} Z`;
}

/** Just the crest line (for rim lighting). */
export function crest(path: string): string {
  return path.replace(/^M0,[\d.]+ L/, 'M').replace(/ L\d+,[\d.]+ Z$/, '');
}

/** Smooth rolling dunes: sum of sines with a sharp slip-face asymmetry. */
export function dunes(seed: number, width: number, baseY: number, amp: number, bottom: number): string {
  const r = rng(seed);
  const waves = Array.from({ length: 4 }, (_, i) => ({ f: (0.004 + r() * 0.006) * (i + 1), p: r() * 6.28, a: amp / (i + 1.4) }));
  let d = `M0,${bottom}`;
  for (let x = 0; x <= width; x += 16) {
    let y = baseY;
    for (const w of waves) {
      const s = Math.sin(x * w.f + w.p);
      y += w.a * (s > 0 ? Math.pow(s, 1.6) : s * 0.55);
    }
    d += ` L${x},${y.toFixed(1)}`;
  }
  return `${d} L${width},${bottom} Z`;
}

export function starList(seed: number, n: number, w: number, h: number) {
  const r = rng(seed);
  return Array.from({ length: n }, () => ({ x: r() * w, y: r() * h, r: 0.4 + r() * 1.1, o: 0.25 + r() * 0.6 }));
}

/** Open polyline following a gentle noisy contour (topographic line), not closed. */
export function contour(seed: number, width: number, y: number, amp: number): string {
  const r = rng(seed);
  const waves = Array.from({ length: 3 }, (_, i) => ({ f: (0.003 + r() * 0.004) * (i + 1), p: r() * 6.28, a: amp / (i + 1) }));
  let d = '';
  for (let x = 0; x <= width; x += 20) {
    let yy = y;
    for (const w of waves) yy += w.a * Math.sin(x * w.f + w.p);
    d += `${x === 0 ? 'M' : 'L'}${x},${yy.toFixed(1)} `;
  }
  return d.trim();
}

export interface CloudBlob { x: number; y: number; rx: number; ry: number; o: number }
/** Clusters of soft ellipses forming cloud banks; tiles seamlessly every `period` px. */
export function cloudBank(seed: number, period: number, y: number, spread: number, n: number): CloudBlob[] {
  const r = rng(seed);
  const out: CloudBlob[] = [];
  for (let c = 0; c < n; c++) {
    const cx = (c + r()) * (period / n);
    const k = 3 + Math.floor(r() * 3);
    for (let i = 0; i < k; i++) out.push({ x: cx + (r() - 0.5) * 170, y: y + (r() - 0.5) * spread, rx: 70 + r() * 110, ry: 16 + r() * 24, o: 0.35 + r() * 0.4 });
  }
  return out;
}
