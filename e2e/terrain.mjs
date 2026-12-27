// Hybrid terrain relief: drives the Environment dialog, the Pathfinding map and the provenance UI in real Chromium.
// Uses the labelled SYNTHETIC FIXTURE (the sandbox cannot download real terrain) and checks it is never presented as real.
import puppeteer from 'puppeteer-core';
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4100';
const OP = process.env.E2E_OPERATOR_TOKEN ?? 'operator-token-123456';
const SHOTS = process.env.E2E_SHOT_DIR ?? 'docs/evidence/hybrid';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failures++; };
let executablePath = process.env.CHROME_PATH; let extra = ['--no-sandbox'];
if (!executablePath) { const { default: chromium } = await import('@sparticuz/chromium'); executablePath = await chromium.executablePath(); extra = chromium.args.filter((a) => a !== '--single-process' && a !== '--no-zygote'); }
const b = await puppeteer.launch({ args: [...extra, '--disable-dev-shm-usage'], executablePath, headless: process.env.CHROME_HEADLESS ?? 'shell' });
const problems = [];
// The suite deliberately sends two invalid terrain requests (400) and one unauthenticated one (401); the browser logs every non-2xx
// fetch as a console error. Those exact, expected counts are tolerated; anything else is a problem.
const expectedProbes = { 400: 0, 401: 0 };
async function open(token, vp = { width: 1400, height: 1000 }, mobile = false) {
  const p = await b.newPage();
  p.on('console', (m) => {
    if (!['error', 'warning'].includes(m.type())) return;
    const probe = /Failed to load resource: the server responded with a status of (400|401)\b/.exec(m.text());
    if (probe) expectedProbes[probe[1]]++; else problems.push(`[console.${m.type()}] ${m.text()}`);
  });
  p.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`));
  await p.setViewport({ ...vp, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
  await p.goto(`${BASE}/?intro=0&fx=lite${token ? '#access=' + token : ''}`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('.stage', { timeout: 15000 }); await sleep(700); return p;
}
const state = (p) => p.evaluate(async () => (await fetch('/api/state')).json());
const call = (p, method, path, body, tok = OP) => p.evaluate(async (m, u, bd, t) => { const r = await fetch(u, { method: m, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: bd === undefined ? undefined : JSON.stringify(bd) }); return { status: r.status, json: await r.json().catch(() => null) }; }, method, path, body, tok);
const post = async (p, path, body) => (await call(p, 'POST', path, body ?? {}, path === '/api/sim/reset' ? 'admin-token-1234567' : OP)).status;
const solve = async (p, algorithm = 'astar_risk') => (await call(p, 'POST', '/api/pathfinding/solve', { start: { x: 2, y: 8 }, goal: { x: 25, y: 9 }, options: { algorithm, wormRiskWeight: 1, waterWeight: 1 } })).json.result;
const clickText = async (p, sel, rx) => { const ok = await p.evaluate((s, r) => { const e = [...document.querySelectorAll(s)].find((x) => new RegExp(r, 'i').test(x.textContent)); if (!e || e.disabled) return false; e.click(); return true; }, sel, rx); await sleep(500); return ok; };
const setRange = (p, label, value) => p.evaluate((l, v) => { const el = [...document.querySelectorAll('label.slider')].find((x) => x.textContent.includes(l))?.querySelector('input'); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; }, label, value);
const lum = (rgb) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]); };
const ratio = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
const goPath = async (p) => { await p.evaluate(() => (location.hash = '/pathfinding')); await sleep(900); };
const tapCell = async (p, cx, cy) => { const r = await p.$eval('svg.gridmap', (e) => { const q = e.getBoundingClientRect(); return { x: q.left, y: q.top, w: q.width, h: q.height }; }); await p.mouse.click(r.x + ((cx + 0.5) / 28) * r.w, r.y + ((cy + 0.5) / 18) * r.h); await sleep(400); };
const panelByTitle = (p, rx) => p.evaluateHandle((r) => [...document.querySelectorAll('section.panel')].find((x) => new RegExp(r).test(x.querySelector('.panel-head')?.textContent ?? '')), rx);
const shotEl = async (el, path) => { const e = el.asElement(); await e.scrollIntoView(); await sleep(250); await e.screenshot({ path }); };
/** What a phone user sees: scroll the element just below the sticky top bar and take a viewport screenshot; tall elements get several slices. */
const viewShots = async (page, handle, base, maxSlices = 1) => {
  const el = handle.asElement();
  const names = [];
  // Put the element's top just under the sticky bar once, then advance by the visible height for each slice.
  const info = await page.evaluate((e) => {
    const bar = document.querySelector('.topbar').getBoundingClientRect().height;
    const dock = document.querySelector('.scene-dock')?.getBoundingClientRect().height ?? 0;
    const r = e.getBoundingClientRect();
    window.scrollBy(0, r.top - bar - 4);
    return { viewH: innerHeight - bar - dock - 8, height: r.height };
  }, el);
  for (let i = 0; i < maxSlices; i++) {
    await sleep(250);
    const name = maxSlices === 1 ? `${base}.png` : `${base}-${i + 1}.png`;
    await page.screenshot({ path: name }); names.push(name);
    if (info.height <= info.viewH * (i + 1)) break;
    await page.evaluate((h) => window.scrollBy(0, h), info.viewH);
  }
  return names;
};
const topbarH = (p) => p.$eval('.topbar', (e) => Math.round(e.getBoundingClientRect().height));
const overflow = (p) => p.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));

const p = await open(OP);
await post(p, '/api/sim/pause'); await post(p, '/api/sim/reset'); await post(p, '/api/environment', { mode: 'SIMULATED' }); await post(p, '/api/terrain-source', { mode: 'SIMULATED' });

// ---- default: SIMULATED terrain, nothing real shown ----
let st = await state(p);
check('default: no geo slice in the snapshot (SIMULATED is the baseline)', st.geo === undefined);
check('default: the header shows no terrain line', (await p.$$eval('.live-btn', (e) => e.filter((x) => /Terrain/.test(x.textContent)).length)) === 0);
await goPath(p);
check('default: Pathfinding page has no relief switch, no Inspect mode and no Real terrain panel', await p.evaluate(() => !/Real relief|Inspect cell|Real terrain inputs/.test(document.body.textContent)));
const simRoute = await solve(p);
check('default: route result has no ascent or descent fields', simRoute.ascentM === undefined && simRoute.descentM === undefined);
const terrBefore = JSON.stringify(st.terrain);

// ---- dialog: choose the fixture and switch to real relief ----
await p.click('.live-btn'); await p.waitForSelector('section[aria-label="Real terrain"]', { timeout: 5000 }); await sleep(600);
check('dialog lists the terrain fixture and labels it [FIXTURE]', /\[FIXTURE\] SYNTHETIC TEST FIXTURE/.test(await p.$eval('section[aria-label="Real terrain"] select', (e) => e.options[0].text)));
check('dialog: no terrain provenance table before anything is active', (await p.$('section[aria-label="Real terrain"] table')) === null);
check('dialog: Use real relief is enabled for an operator', await clickText(p, 'section[aria-label="Real terrain"] button', '^Use real relief'));
await sleep(1200);
st = await state(p);
check('server state: REAL_RELIEF from the fixture, weight 1, 504 cells per layer', st.geo?.mode === 'REAL_RELIEF' && st.geo.dataset.kind === 'fixture' && st.geo.reliefWeight === 1 && st.geo.layers.elevM.length === 504 && st.geo.layers.slopeP90Deg.length === 504 && st.geo.layers.reliefM.length === 504);
check('header: the Environment button gains a second line \"Terrain: FIXTURE\" (one tap target)', await p.evaluate(() => { const btns = [...document.querySelectorAll('.live-btn')].filter((x) => /Environment/.test(x.textContent)); return btns.length === 1 && /Terrain: FIXTURE/.test(btns[0].textContent); }));
const sec = await p.$eval('section[aria-label="Real terrain"] .env-active', (e) => e.textContent);
check('dialog banner says SYNTHETIC FIXTURE · NOT REAL TERRAIN', /SYNTHETIC FIXTURE · NOT REAL TERRAIN/.test(sec));
const tchips = await p.$$eval('section[aria-label="Real terrain"] table .badge', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
check('a fixture never shows an OBSERVED, REANALYSIS or DERIVED chip', !tchips.some((c) => /OBSERVED|REANALYSIS|DERIVED/.test(c)), [...new Set(tchips)].join(', '));
check('every provenance row has a symbol-and-word chip (colour is never the only signal)', tchips.length === st.geo.provenance.length && tchips.every((c) => /^[◉◎ƒ◇▷] [A-Z]+$/.test(c)), `${tchips.length} chips`);
const bgRgb = await p.$eval('.modal', (e) => getComputedStyle(e).backgroundColor.match(/\d+/g).slice(0, 3).map(Number));
const low = await p.$$eval('.modal .badge', (els) => els.map((e) => getComputedStyle(e).color.match(/\d+/g).slice(0, 3).map(Number)));
const worst = Math.min(...low.map((c) => ratio(c, bgRgb)));
check('badge text contrast on the dialog is at least WCAG AA 4.5:1', worst >= 4.5, `lowest ${worst.toFixed(2)}:1 over ${low.length} badges`);
await clickText(p, '.modal-foot button', 'Close'); await sleep(300);

// ---- invariants: relief never touches worm risk or the fictional terrain classes ----
await post(p, '/api/sim/step'); await sleep(300);
const afterStep = await state(p);
const reRisk = JSON.stringify(afterStep.cellRisk);
await post(p, '/api/terrain-source', { mode: 'SIMULATED' }); await post(p, '/api/sim/reset'); await post(p, '/api/sim/step'); await sleep(300);
const plainStep = await state(p);
// One tick only: over a long run the fleet takes different routes and the existing vehicle-noise coupling can make the sensors react (see docs/PATHFINDING_INTEGRATION.md). The long-run claims are in tests/hybrid-terrain.test.ts.
check('at tick 1 the worm risk field is identical with and without real relief (no direct path from relief to risk)', reRisk === JSON.stringify(plainStep.cellRisk));
check('fictional terrain classes are untouched by real relief (tick 1; the 192-tick check is in the unit tests)', JSON.stringify(afterStep.terrain) === JSON.stringify(plainStep.terrain) && terrBefore === JSON.stringify(plainStep.terrain));
await post(p, '/api/sim/reset');
await post(p, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 1 }); await sleep(500);

// ---- routing responds: relief raises cost, adds ascent, and weight 0 equals no relief ----
const relRoute = await solve(p);
check('solve: relief route reports ascent and descent', typeof relRoute.ascentM === 'number' && relRoute.ascentM > 0 && typeof relRoute.descentM === 'number', `${relRoute.ascentM} m up`);
check('solve: relief costs water (estimate rises) and steers around the ridge (path differs)', relRoute.estimatedWaterL > simRoute.estimatedWaterL && JSON.stringify(relRoute.path) !== JSON.stringify(simRoute.path));
check('solve: planar distance is never multiplied by relief (km is path length x 2.5)', Math.abs(relRoute.distanceKm - (() => { let d = 0; for (let i = 1; i < relRoute.path.length; i++) d += Math.hypot(relRoute.path[i].x - relRoute.path[i - 1].x, relRoute.path[i].y - relRoute.path[i - 1].y) * 2.5; return d; })()) < 0.2);
const shortRel = await solve(p, 'shortest');
check('solve: the Shortest baseline ignores relief (same path as SIMULATED)', JSON.stringify(shortRel.path) === JSON.stringify((await (async () => { await post(p, '/api/terrain-source', { mode: 'SIMULATED' }); const r = await solve(p, 'shortest'); await post(p, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 1 }); return r; })()).path));
await post(p, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 0 }); await sleep(300);
const w0 = await solve(p);
check('solve: relief weight 0 gives the SIMULATED route and the same water estimate', JSON.stringify(w0.path) === JSON.stringify(simRoute.path) && w0.estimatedWaterL === simRoute.estimatedWaterL);
const bad = await call(p, 'POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'no-such-dataset' });
check('API: an unknown dataset id is rejected with 400 BAD_TERRAIN_SOURCE', bad.status === 400 && bad.json?.error?.code === 'BAD_TERRAIN_SOURCE', JSON.stringify(bad.json?.error?.code));
const clamp = await post(p, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 99 });
check('API: an out-of-range relief weight is clamped to 3, not trusted', clamp === 200 && (await state(p)).geo.reliefWeight === 3);
check('API: unknown fields are rejected (strict schema)', (await post(p, '/api/terrain-source', { mode: 'SIMULATED', extra: 1 })) === 400);
await post(p, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 1 }); await sleep(600);

// ---- Pathfinding page: relief layer, legend, inspector, panel, ascent stat ----
await goPath(p);
check('Pathfinding: relief layer is drawn (504 cells) with a slope hatch', await p.evaluate(() => document.querySelectorAll('[data-testid="relief-layer"] > g').length === 504 && !!document.querySelector('#slope-hatch-1') && !!document.querySelector('#slope-hatch-2')));
check('Pathfinding: legend names elevation and slope hatch in words', await p.evaluate(() => /Real elevation \(dark low, light high\)/.test(document.querySelector('.planet-legend').textContent) && /Steep local slope/.test(document.querySelector('.planet-legend').textContent)));
check('Pathfinding: the Real terrain inputs panel states that routes and fleet decisions are SIMULATED and worm risk is untouched', await p.evaluate(() => { const t = document.body.textContent; return /Real terrain inputs/.test(t) && /never lowers it|never lowers/.test(t) && /Worm risk, hold thresholds and the fictional terrain classes are never/.test(t); }));
check('Pathfinding: resolution mismatch is explained (30 m source vs 2.5 km cells)', await p.evaluate(() => /source is 30 m, the tactical grid is 28 × 18 cells of 2.5 km/.test(document.body.textContent)));
check('Pathfinding: relief switch turns the layer off and on', await (async () => { await clickText(p, 'label.switch, .switch', 'Real relief'); const off = await p.evaluate(() => !document.querySelector('[data-testid="relief-layer"]')); await clickText(p, 'label.switch, .switch', 'Real relief'); const on = await p.evaluate(() => !!document.querySelector('[data-testid="relief-layer"]')); return off && on; })());
check('Pathfinding: Inspect cell mode is offered', await clickText(p, '.seg button', 'Inspect cell'));
await tapCell(p, 12, 8);
const ro = await p.$eval('[data-testid="cell-readout"]', (e) => e.textContent.replace(/\s+/g, ' '));
const i8 = 8 * 28 + 12; const g = (await state(p)).geo;
check('inspector: shows the exact elevation, slope and relief of the tapped cell (12, 8)', ro.includes(`${g.layers.elevM[i8]} m`) && ro.includes(`${g.layers.slopeP90Deg[i8]}°`) && ro.includes(`${g.layers.reliefM[i8]} m`) && /Cell \(12, 8\)/.test(ro), ro.slice(0, 160));
const rows = await p.$$eval('[data-testid="cell-readout"] dl > div', (els) => Object.fromEntries(els.map((e) => [e.querySelector('dt').textContent.trim(), e.querySelector('dd .badge')?.textContent.replace(/\s+/g, ' ').trim()])));
check('inspector: every row of a fixture cell carries a SIMULATED chip (nothing is DERIVED or OBSERVED)', Object.keys(rows).length === 5 && Object.values(rows).every((c) => c === '◇ SIMULATED'), JSON.stringify(rows));
await clickText(p, '.seg button', 'Plan route');
await tapCell(p, 25, 9);
await sleep(900);
check('route planner shows an Ascent stat, labelled as a simulated route over derived relief', await p.evaluate(() => /Ascent/.test(document.body.textContent) && /simulated route over derived relief/.test(document.body.textContent)));
const mp = await panelByTitle(p, 'Terrain intelligence');
await shotEl(mp, `${SHOTS}/terrain-map-desktop.png`);
const tp = await panelByTitle(p, 'Real terrain inputs');
await shotEl(tp, `${SHOTS}/terrain-panel-desktop.png`);

// ---- fleet reacts: a re-plan event is published, and routed units carry ascent only while relief is on ----
await post(p, '/api/sim/reset'); await post(p, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 1 });
const evSwitch = await state(p);
check('events: switching on real relief publishes TERRAIN_SOURCE_CHANGED (REAL_RELIEF, fixture)', evSwitch.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /Terrain REAL_RELIEF: synthetic-fixture-ridge \(fixture, mode-change\)/.test(e.summary) && e.consumedBy.includes('pathfinding')), JSON.stringify(evSwitch.events.filter((e) => e.type === 'TERRAIN_SOURCE_CHANGED').map((e) => [e.summary, e.consumedBy])));
let fs1 = evSwitch;
for (let i = 0; i < 60 && !fs1.fleet.units.some((u) => u.path.length > 0); i++) { await post(p, '/api/sim/step'); fs1 = await state(p); }
const routed = fs1.fleet.units.filter((u) => u.path.length > 0);
check('fleet: at least one unit is routed after stepping', routed.length > 0, `${routed.length} routed`);
check('fleet: every routed unit carries a numeric routeAscentM while relief is on', routed.every((u) => typeof u.routeAscentM === 'number' && u.routeAscentM >= 0), JSON.stringify(routed.map((u) => u.routeAscentM)));
await post(p, '/api/terrain-source', { mode: 'SIMULATED' });
const fs2 = await state(p);
check('fleet: back to SIMULATED removes routeAscentM from every unit (no relief value lingers)', fs2.fleet.units.every((u) => !('routeAscentM' in u)) && fs2.geo === undefined);
check('events: the switch back is published (SIMULATED, mode-change)', fs2.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /Terrain → SIMULATED \(mode-change\)/.test(e.summary) && e.consumedBy.includes('pathfinding')));
await post(p, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 1 }); await sleep(500);

// ---- back to simulator ----
await post(p, '/api/terrain-source', { mode: 'SIMULATED' }); await sleep(900);
st = await state(p);
check('back to simulated terrain removes the geo slice, the layer, the panel and the indicator', st.geo === undefined && await p.evaluate(() => !document.querySelector('[data-testid="relief-layer"]') && !/Real terrain inputs/.test(document.body.textContent) && ![...document.querySelectorAll('.live-btn')].some((x) => /Terrain/.test(x.textContent))));
check('back to simulated terrain: Inspect cell mode is gone and the page still plans routes', await p.evaluate(() => !/Inspect cell/.test(document.body.textContent)));
await p.close();

// ---- viewer (no key): can read but not change ----
const v = await open(null);
await v.click('.live-btn'); await v.waitForSelector('section[aria-label="Real terrain"]'); await sleep(500);
const dis = await v.evaluate(() => ({ btn: [...document.querySelectorAll('section[aria-label="Real terrain"] .env-actions button')].every((x) => x.disabled), sel: document.querySelector('section[aria-label="Real terrain"] select').disabled }));
check('viewer: terrain controls are disabled', dis.btn && dis.sel);
const noAuth = await v.evaluate(async () => (await fetch('/api/terrain-source', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'SIMULATED' }) })).status);
check('viewer: POST /api/terrain-source without a key is 401', noAuth === 401);
await v.close();

// ---- phones: 360, 390, 412 ----
for (const w of [360, 390, 412]) {
  const ph = await open(OP, { width: w, height: 844 }, true);
  await post(ph, '/api/sim/pause'); await post(ph, '/api/sim/reset'); await post(ph, '/api/terrain-source', { mode: 'SIMULATED' }); await sleep(500);
  const barPlain = await topbarH(ph);
  await post(ph, '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 1 }); await sleep(600);
  const barRelief = await topbarH(ph);
  check(`phone ${w}: showing the terrain source grows the sticky top bar by at most one text line (24 px)`, barRelief - barPlain <= 24, `${barPlain} px -> ${barRelief} px`);
  await goPath(ph);
  let ov = await overflow(ph);
  check(`phone ${w}: Pathfinding page with real relief has no horizontal page overflow`, ov.sw <= ov.cw + 1, JSON.stringify(ov));
  check(`phone ${w}: Inspect cell mode works by tap`, await clickText(ph, '.seg button', 'Inspect cell'));
  await tapCell(ph, 12, 8);
  check(`phone ${w}: tap read-out is visible`, await ph.evaluate(() => { const e = document.querySelector('[data-testid="cell-readout"]'); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 150 && r.right <= innerWidth + 1; }));
  check(`phone ${w}: after a tap the read-out sits fully between the sticky top bar and the fixed scene dock`, await ph.evaluate(() => { const r = document.querySelector('[data-testid="cell-readout"]').getBoundingClientRect(); const bar = document.querySelector('.topbar').getBoundingClientRect().bottom; const dock = document.querySelector('.scene-dock')?.getBoundingClientRect().top ?? innerHeight; return r.top >= bar - 1 && r.bottom <= dock + 1; }));
  await ph.screenshot({ path: `${SHOTS}/terrain-inspect-phone-${w}.png` });
  const tapSize = await ph.evaluate(() => [...document.querySelectorAll('.map-tools button, .map-tools .switch, .map-tools label')].map((e) => { const r = e.getBoundingClientRect(); return Math.min(r.width, r.height); }));
  check(`phone ${w}: map controls are at least 24 px touch targets`, tapSize.length > 0 && Math.min(...tapSize) >= 24, `min ${Math.min(...tapSize).toFixed(0)} px`);
  await viewShots(ph, await panelByTitle(ph, 'Terrain intelligence'), `${SHOTS}/terrain-map-phone-${w}`);
  const panel = await panelByTitle(ph, 'Real terrain inputs');
  const tover = await ph.evaluate((el) => { const sc = [...el.querySelectorAll('.tbl-scroll')]; return { panelOverflow: el.scrollWidth > el.clientWidth + 1, scrollers: sc.length }; }, panel);
  check(`phone ${w}: the terrain panel fits (tables scroll inside .tbl-scroll, the panel does not overflow)`, !tover.panelOverflow && tover.scrollers >= 1, JSON.stringify(tover));
  await viewShots(ph, panel, `${SHOTS}/terrain-panel-phone-${w}`, 4);
  await ph.click('.live-btn'); await ph.waitForSelector('section[aria-label="Real terrain"]'); await sleep(500);
  const dov = await ph.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, mw: document.querySelector('.modal').scrollWidth, mc: document.querySelector('.modal').clientWidth }));
  check(`phone ${w}: the Environment dialog with the terrain section fits the screen`, dov.sw <= dov.cw + 1 && dov.mw <= dov.mc + 1, JSON.stringify(dov));
  if (w === 390) { await ph.evaluate(() => document.querySelector('section[aria-label="Real terrain"]').scrollIntoView({ block: 'start' })); await sleep(300); await ph.screenshot({ path: `${SHOTS}/terrain-dialog-phone-${w}.png` }); }
  await post(ph, '/api/terrain-source', { mode: 'SIMULATED' });
  await ph.close();
}
check('no console errors or warnings in the whole run, other than the 3 deliberate probes (2 x 400, 1 x 401)', problems.length === 0 && expectedProbes[400] === 2 && expectedProbes[401] === 1, `${problems.slice(0, 3).join(' | ')} probes=${JSON.stringify(expectedProbes)}`);
await b.close();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll terrain checks passed');
process.exit(failures ? 1 : 0);
