// Legibility: measures real text contrast against the real rendered pixels for one scene at one time of day.
import { backgroundLuminance, contrast, decode, launchBrowser, lum, openPage, sleep, stepToHour } from './lib.mjs';

const [, , scene = 'desert', hour = '12', moduleName = 'overview'] = process.argv;
const b = await launchBrowser();
const problems = [];
const p = await openPage(b, { query: `?intro=0&fx=full&scene=${scene}`, problems });
await stepToHour(p, +hour);
await p.evaluate((m) => (location.hash = '/' + m), moduleName);
await sleep(2200);
const items = await p.evaluate(() => {
  const sel = '.stat-value, .stat-label, .stat-sub, .kicker, .note, .tbl td, .tbl th, .eng-name, .eng-note, .eng-val, .panel-head h3, .alert-main span, .situation, .btn, .badge, .meter-top, .dock-read, .dock-group button, .rail-label, .top-clock span, .top-title h1, .ev-sum';
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    if (!el.textContent.trim() || el.children.length > 3) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 6 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
    // An element covered by another fixed layer (the scene dock, a dialog) is not being read at this scroll position, so the
    // pixels at its position measure the cover, not the element. Such samples are skipped and counted, never silently.
    const hit = document.elementFromPoint(Math.min(innerWidth - 1, r.x + r.width / 2), Math.min(innerHeight - 1, r.y + r.height / 2));
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) { window.__covered = (window.__covered ?? 0) + 1; continue; }
    const cs = getComputedStyle(el);
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(cs.color);
    if (!m) continue;
    out.push({ cls: (el.className.baseVal ?? el.className).toString().split(' ')[0] || el.tagName.toLowerCase(), rect: { x: r.x, y: r.y, width: r.width, height: r.height }, rgb: [+m[1], +m[2], +m[3]], size: parseFloat(cs.fontSize), weight: +cs.fontWeight || 400, text: el.textContent.trim().slice(0, 28) });
  }
  return out;
});
const covered = await p.evaluate(() => window.__covered ?? 0);
const png = decode(await p.screenshot({ type: 'png' }));
const rows = [];
for (const it of items) {
  const bg = backgroundLuminance(png, it.rect, it.rgb);
  if (bg == null) continue;
  const ratio = contrast(lum(...it.rgb), bg);
  const large = it.size >= 24 || (it.size >= 18.66 && it.weight >= 700);
  rows.push({ cls: it.cls, text: it.text, ratio, need: large ? 3 : 4.5, size: it.size });
}
const worst = [...rows].sort((a, c) => a.ratio / a.need - c.ratio / c.need).slice(0, 5);
const below = rows.filter((r) => r.ratio < r.need);
const median = rows.map((r) => r.ratio).sort((a, c) => a - c)[Math.floor(rows.length / 2)];
const res = { kind: 'contrast', scene, hour: +hour, module: moduleName, samples: rows.length, minRatio: +Math.min(...rows.map((r) => r.ratio)).toFixed(2), medianRatio: +median.toFixed(2), belowAA: below.length, worst: worst.map((w) => `${w.cls} "${w.text}" ${w.ratio.toFixed(2)}:1 (need ${w.need})`) };
console.log('RESULT ' + JSON.stringify(res));
console.log(`${scene}@${hour}h ${moduleName}: ${rows.length} text samples, min ${res.minRatio}:1, median ${res.medianRatio}:1, below WCAG AA: ${below.length}${covered ? ` (${covered} sample(s) skipped because a fixed layer covers them at this scroll position)` : ''}`);
for (const w of res.worst) console.log('   worst: ' + w);
await b.close();
process.exit(below.length > 0 ? 1 : 0);
