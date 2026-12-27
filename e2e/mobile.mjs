// Phone-sized, touch-emulated checks (real Chromium). Run through `npm run e2e` or directly with E2E_BASE_URL.
import puppeteer from 'puppeteer-core';
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4100';
const OP = process.env.E2E_OPERATOR_TOKEN ?? 'operator-token-123456';
const MODS = ['overview', 'spice', 'sandworm', 'water', 'security', 'pathfinding'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failures++; };
let executablePath = process.env.CHROME_PATH; let extra = ['--no-sandbox'];
if (!executablePath) { const { default: chromium } = await import('@sparticuz/chromium'); executablePath = await chromium.executablePath(); extra = chromium.args.filter((a) => a !== '--single-process' && a !== '--no-zygote'); }
const b = await puppeteer.launch({ args: [...extra, '--disable-dev-shm-usage'], executablePath, headless: process.env.CHROME_HEADLESS ?? 'shell' });
const problems = [];
async function open(width, token) {
  const p = await b.newPage();
  p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`[console.${m.type()}] ${m.text()}`); });
  p.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`));
  await p.setViewport({ width, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await p.goto(`${BASE}/?intro=0&fx=lite${token ? '#access=' + token : ''}`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('.stage', { timeout: 15000 }); await sleep(900); return p;
}
const api = async (p, path) => p.evaluate(async (u) => (await fetch(u)).json(), path);
const post = (p, path, body) => p.evaluate(async (u, bd, t) => (await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify(bd ?? {}) })).status, path, body, path === '/api/sim/reset' ? 'admin-token-1234567' : OP);

for (const width of [360, 390, 412]) {
  const p = await open(width, OP);
  await post(p, '/api/sim/reset');
  const over = [];
  for (const m of MODS) {
    await p.evaluate((x) => (location.hash = '/' + x), m); await sleep(450);
    const o = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, iw: innerWidth }));
    if (o.sw > o.cw + 1 || o.iw !== width) over.push(`${m}:${o.sw}/${o.cw}/iw${o.iw}`);
  }
  check(`${width}px touch: no horizontal overflow and no zoom-out on any of the 6 dashboards`, over.length === 0, over.join(' | ') || '');
  await p.evaluate(() => (location.hash = '/overview')); await sleep(400);
  const r = await p.evaluate(() => { const e = [...document.querySelectorAll('button')].find((x) => /Start/.test(x.textContent)); const q = e.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2, w: q.width, h: q.height, onScreen: q.left >= 0 && q.right <= innerWidth }; });
  check(`${width}px: Start button is fully on screen and at least 24x24 CSS px (WCAG 2.2 target size)`, r.onScreen && r.w >= 24 && r.h >= 24, `${Math.round(r.w)}x${Math.round(r.h)}`);
  await p.touchscreen.tap(r.x, r.y); await sleep(1500);
  check(`${width}px: a real touch tap on Start runs the simulation`, (await api(p, '/api/state')).running === true);
  const scn = await p.evaluate(() => { const e = document.querySelector('.scn-btn'); const q = e.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 }; });
  await p.touchscreen.tap(scn.x, scn.y); await sleep(500);
  check(`${width}px: tapping Scenario opens its dialog`, (await p.$('.modal')) !== null);
  // The fixed scene dock must never hide the last content for good: scrolled to the end, the page's last panel ends above it.
  const clear = await p.evaluate(async () => { window.scrollTo(0, document.documentElement.scrollHeight); await new Promise((r) => setTimeout(r, 300)); const d = document.querySelector('.scene-dock').getBoundingClientRect(); const kids = [...document.querySelectorAll('.stage > *:not(.warp)')]; const last = kids[kids.length - 1].getBoundingClientRect(); return { dockTop: Math.round(d.top), lastBottom: Math.round(last.bottom) }; });
  check(`${width}px: scrolled to the end, the last panel sits above the fixed scene dock`, clear.lastBottom <= clear.dockTop, `lastBottom=${clear.lastBottom} dockTop=${clear.dockTop}`);
  await post(p, '/api/sim/pause'); await p.close();
}
// Viewer-only on a phone: controls disabled AND the reason is visible text (a title tooltip is invisible on touch).
const v = await open(390, null);
const vs = await v.evaluate(() => { const e = [...document.querySelectorAll('button')].find((x) => /Start|Resume|Pause/.test(x.textContent)); const h = document.querySelector('.ro-hint'); const hr = h?.getBoundingClientRect(); return { disabled: e?.disabled, hint: h?.textContent ?? null, hintVisible: !!hr && hr.width > 0 && hr.right <= innerWidth }; });
check('viewer-only phone: controls are disabled', vs.disabled === true);
check('viewer-only phone: a visible on-screen note explains the key is needed', vs.hintVisible && /operator key/.test(vs.hint ?? ''), vs.hint ?? 'missing');
check('no console errors or warnings across the phone run', problems.length === 0, problems.slice(0, 3).join(' | '));
await b.close();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll phone checks passed');
process.exit(failures ? 1 : 0);
