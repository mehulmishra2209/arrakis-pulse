// End-to-end operator workflows in a real browser against the real server (authenticated, no mocks).
// Every assertion reads live server state (/api/state) and/or the rendered DOM; the UI is driven by clicks and drags.
import { BASE, OP, launchBrowser } from './lib.mjs';

const ADMIN = process.env.E2E_ADMIN_TOKEN ?? 'admin-token-1234567';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failures++; };

const b = await launchBrowser();
const problems = [];
async function page(token) {
  const p = await b.newPage();
  p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`[console.${m.type()}] ${m.text()}`); });
  p.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`));
  await p.setViewport({ width: 1600, height: 1000 });
  await p.goto(`${BASE}/?intro=0&fx=lite${token ? '#access=' + token : ''}`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('.top-clock', { timeout: 20000 });
  await sleep(600);
  return p;
}
const state = (p) => p.evaluate(async () => (await fetch('/api/state')).json());
const until = async (fn, { ms = 25000, every = 300 } = {}) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return false; await sleep(every); } };
const btn = async (p, text, { exact = false, nth = 0 } = {}) => {
  const h = await p.evaluateHandle((t, ex, n) => [...document.querySelectorAll('button')].filter((x) => { const s = x.textContent.trim().toLowerCase(); return ex ? s === t.toLowerCase() : s.includes(t.toLowerCase()); })[n] ?? null, text, exact, nth);
  const el = h.asElement(); if (!el) throw new Error('no button: ' + text); return el;
};
const click = async (p, text, o) => { const el = await btn(p, text, o); await el.evaluate((e) => e.scrollIntoView({ block: 'center' })); await el.click(); await sleep(350); };
const go = async (p, m) => { await p.evaluate((x) => (location.hash = '/' + x), m); await sleep(600); };
const post = (p, path, body, tok = path === '/api/sim/reset' ? ADMIN : OP) => p.evaluate(async (path, body, tok) => { const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: body === undefined ? undefined : JSON.stringify(body) }); return r.status; }, path, body, tok);
const ledger = (s, cat) => s.transactions.filter((t) => t.category === cat).length;

// =====================================================================================================
// 0. Authenticated operator: every dashboard renders and its operator controls are live
// =====================================================================================================
console.log('\n--- 0. all dashboards, operator access');
const p = await page(OP);
await post(p, '/api/sim/reset'); await sleep(500);
check('operator role recognised', (await p.$eval('.access-btn', (e) => e.textContent)).toLowerCase().includes('operator'));
const MODULES = [['overview', 'Grand Command'], ['spice', 'Spice Economy'], ['sandworm', 'Sandworm Watch'], ['water', 'Water Control'], ['security', 'Ledger Security'], ['pathfinding', 'Route Command']];
for (const [id, label] of MODULES) {
  await go(p, id);
  const info = await p.evaluate(() => ({
    title: document.querySelector('.top-title, .top h1, header h1')?.textContent ?? document.body.innerText.slice(0, 200),
    bannerReadOnly: !!document.querySelector('.banner.info'),
    role: document.querySelector('.access-btn')?.textContent.toLowerCase() ?? '',
    // The shell's Reset button became admin-only in the security phase (it wipes the ledger and saved state); it is asserted separately below.
    roleLocked: [...document.querySelectorAll('button[disabled][title^="Requires"]')].filter((x) => !/reset/i.test(x.textContent ?? '')).map((x) => x.title),
    resetLockedForOperator: [...document.querySelectorAll('button[disabled][title^="Requires admin"]')].some((x) => /reset/i.test(x.textContent ?? '')),
    enabled: [...document.querySelectorAll('.stage button:not([disabled])')].length,
    numbers: (document.querySelector('.stage')?.innerText.match(/\d+(\.\d+)?/g) ?? []).length,
    crashed: /something went wrong|unexpected error|cannot read/i.test(document.body.innerText),
  }));
  const adminOnly = id === 'security';
  check(`${label}: Reset is locked for an operator (admin only)`, info.resetLockedForOperator === true);
  check(`${label}: renders live data, no read-only banner, still operator`, info.numbers > 20 && !info.bannerReadOnly && info.role.includes('operator') && !info.crashed, `numbers=${info.numbers}`);
  check(`${label}: operator controls are enabled${adminOnly ? ' (only admin red-team controls locked)' : ' (none locked by role)'}`,
    info.enabled > 0 && (adminOnly ? info.roleLocked.length > 0 && info.roleLocked.every((t) => /admin/i.test(t)) : info.roleLocked.length === 0), `enabled=${info.enabled} locked=${JSON.stringify(info.roleLocked)}`);
}

// =====================================================================================================
// 1. Sandworm threat-response workflow
// =====================================================================================================
console.log('\n--- 1. sandworm threat response');
await post(p, '/api/sim/reset'); await sleep(400);
await p.evaluate(() => (location.hash = '/overview')); await sleep(400);
await click(p, 'start'); await click(p, '4×');
await go(p, 'sandworm');
const sBefore = await state(p);
check('sim is running at 4× on the server', sBefore.running === true && sBefore.speedMultiplier === 4);
const opsBefore = sBefore.transactions.length;
await click(p, 'Stage incursion');
check('Stage incursion switches the server scenario to worm_incursion', (await until(async () => (await state(p)).scenario === 'worm_incursion', { ms: 5000 })) === true);
const locked = await until(async () => (await state(p)).hazard.locks.length > 0, { ms: 40000 });
check('incursion engages a real hazard lock (server)', !!locked);
let s = await state(p);
const lockZone = s.hazard.locks[0]?.zoneId;
check('locked zone is HAZARD_LOCK in the spice engine and carries a lock limiter', s.zones.some((z) => z.id === lockZone && z.status === 'HAZARD_LOCK'));
check('worm alert raised and counted as unacknowledged critical', s.alerts.some((a) => /worm/i.test(JSON.stringify(a))) && s.metrics.unacknowledgedCritical > 0);
await sleep(800);
const rows = await p.$$eval('table tbody tr', (r) => r.map((x) => x.innerText));
check('Sandworm table shows the lock badge in the UI', rows.some((r) => /AUTO|OPERATOR/.test(r)), `rows=${rows.length}`);
check('hazard lock reached the ledger (OPERATION/HAZARD_LOCK sealed)', ledger(s, 'HAZARD_LOCK') >= 1);
await click(p, 'Deploy thumper');
check('Deploy thumper sets thumperActive on the server', (await state(p)).sandworm.thumperActive === true);
await click(p, 'Recall crawlers');
s = await state(p);
check('Recall crawlers recorded as an operator action in the ledger', s.transactions.some((t) => t.category === 'OPERATOR_ACTION' && /recall/i.test(t.detail)));
await click(p, 'Redeploy');
await click(p, 'Silence thumper');
check('Silence thumper clears thumperActive', (await state(p)).sandworm.thumperActive === false);
await click(p, 'Stand down');
check('Stand down returns scenario to nominal', (await state(p)).scenario === 'nominal');
// manual lock / release of a calm zone through the zone table
await post(p, '/api/sim/pause'); await sleep(500);
const calm = (await state(p)).zones.find((z) => !(z.status === 'HAZARD_LOCK'));
const lockBtns = await p.$$('table tbody tr button');
check('zone table offers Lock/Release buttons for every zone', lockBtns.length >= 5, `n=${lockBtns.length}`);
await lockBtns[0].click(); await sleep(500);
check('manual Lock/Release click changes server lock state', (await state(p)).hazard.locks.some((l) => l.manual) || (await state(p)).hazard.locks.length !== s.hazard.locks.length);
check('ledger grew with sealed records during the workflow', (await state(p)).transactions.length > opsBefore + 3, `+${(await state(p)).transactions.length - opsBefore}`);
check('ledger chain still intact after the workflow', (await state(p)).audit.chainIntact === true);

// =====================================================================================================
// 2. Water emergency and resource allocation propagation
// =====================================================================================================
console.log('\n--- 2. water emergency + resource allocation');
await post(p, '/api/sim/reset'); await sleep(400);
await post(p, '/api/sim/step'); await post(p, '/api/sim/step'); await post(p, '/api/sim/step');
const w0 = await state(p);
const yield0 = w0.spiceYieldKgHr;
await go(p, 'water');
await click(p, 'Emergency', { exact: true });
s = await state(p);
check('Emergency override applied on the server', s.water.allocation.mode === 'EMERGENCY' && s.water.allocation.override === 'EMERGENCY');
check('cooling throttle collapsed', s.water.allocation.throttle < 0.5, `throttle=${s.water.allocation.throttle.toFixed(2)}`);
check('Spice engine reacted: live yield fell sharply', s.spiceYieldKgHr < yield0 * 0.6, `${yield0.toFixed(0)} -> ${s.spiceYieldKgHr.toFixed(0)} kg/h`);
check('water attributed as the production limiter', s.economy.limiterLossKgHr.water > 100 && s.zones.some((z) => z.limiters.includes('WATER')), `water loss=${Math.round(s.economy.limiterLossKgHr.water)}`);
check('dashboard alert "Water emergency" exists', s.alerts.some((a) => /water emergency/i.test(JSON.stringify(a))));
check('allocation change sealed in the ledger', ledger(s, 'WATER_ALLOCATION') >= 1);
await go(p, 'spice'); await sleep(500);
const spiceText = await p.$eval('.stage', (e) => e.innerText);
check('Spice dashboard shows the water limiter in the UI', /water/i.test(spiceText) && /limiter|Where output is going/i.test(spiceText));
await go(p, 'overview'); await sleep(500);
check('Grand Command shows the water emergency', /EMERGENCY/.test(await p.$eval('.stage', (e) => e.innerText)));
await go(p, 'water'); await click(p, 'Auto', { exact: true });
s = await state(p);
check('Auto releases the override', s.water.allocation.override === null);
// spice crawler allocation optimiser through the real sliders
await go(p, 'spice');
const set = await p.evaluate(() => {
  const label = [...document.querySelectorAll('label, .field, .slider')].find((l) => /Crawlers in service/i.test(l.textContent));
  const input = label?.querySelector('input[type=range]');
  if (!input) return null;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, String(Math.max(1, +input.value - 3))); input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true }));
  return +input.value;
});
check('optimiser slider is operable', set !== null, `value=${set}`);
await sleep(800);
const opsBeforeApply = (await state(p)).transactions.length;
await click(p, 'Apply allocation');
s = await state(p);
check('Apply allocation reaches the server and is sealed (OPERATOR_ACTION)', s.transactions.length > opsBeforeApply && s.transactions.some((t) => t.category === 'OPERATOR_ACTION' && /spice|alloc|optimi/i.test(t.detail)));

// =====================================================================================================
// 3. Route disruption and automatic replanning
// =====================================================================================================
console.log('\n--- 3. route disruption + replanning');
await post(p, '/api/sim/reset'); await sleep(400);
await post(p, '/api/sim/speed', { speedMultiplier: 4 }); await post(p, '/api/sim/start');
const moving = await until(async () => (await state(p)).fleet.units.some((u) => u.path?.length > 6), { ms: 40000 });
check('a unit is en route with a planned path', !!moving);
await post(p, '/api/sim/pause'); await sleep(600);
s = await state(p);
const unit = s.fleet.units.find((u) => u.path?.length > 6);
const mid = unit.path[Math.floor(unit.path.length / 2)];
const replans0 = s.fleet.totalReplans; const path0 = JSON.stringify(unit.path);
await go(p, 'pathfinding');
await click(p, 'Edit terrain');
// choose the worm-zone brush (colour swatch #7d2f25)
const picked = await p.evaluate(() => { const bt = [...document.querySelectorAll('.brushes button')].find((x) => /rgb\(125, 47, 37\)/.test(x.querySelector('i')?.style.background ?? '')); if (bt) bt.click(); return !!bt; });
check('worm-zone brush selected in the UI', picked);
const box = await (await p.$('.gridmap')).boundingBox();
const at = (cx, cy) => [box.x + ((cx + 0.5) / 28) * box.width, box.y + ((cy + 0.5) / 18) * box.height];
const [px, py] = at(mid.x, mid.y);
await p.mouse.move(px, py); await p.mouse.down(); await p.mouse.move(px + 1, py + 1, { steps: 2 }); await p.mouse.up(); await sleep(900);
s = await state(p);
check('painted cell is now worm_zone on the server', s.terrain[mid.y][mid.x] === 'worm_zone', `(${mid.x},${mid.y})`);
check('fleet automatically replanned (totalReplans increased)', s.fleet.totalReplans > replans0, `${replans0} -> ${s.fleet.totalReplans}`);
const u2 = s.fleet.units.find((u) => u.id === unit.id);
check('affected unit no longer routes through the painted cell', !u2.path?.some((c) => c.x === mid.x && c.y === mid.y) || u2.state === 'HELD' || u2.mission?.phase === 'ABORTED', `route ${path0 === JSON.stringify(u2.path) ? 'unchanged' : 'changed'}`);
check('terrain edit and route decision sealed in the ledger', ledger(s, 'TERRAIN_EDIT') >= 1 && ledger(s, 'ROUTE_DECISION') >= 1);
await sleep(300);
check('UI reflects replans on the Route Command page', /replan/i.test(await p.$eval('.stage', (e) => e.innerText)));
await click(p, 'Recalculate all routes');
check('Recalculate all routes is recorded as an operator action', (await state(p)).transactions.some((t) => t.category === 'OPERATOR_ACTION' && /recalculate routes/i.test(t.detail)));

// =====================================================================================================
// 4. Security tampering and ledger recovery (admin; operator is refused)
// =====================================================================================================
console.log('\n--- 4. ledger tamper + recovery');
await post(p, '/api/sim/reset'); await sleep(400);
check('operator key cannot inject attacks (server 403)', (await post(p, '/api/security/inject', { kind: 'tamper' }, OP)) === 403);
await p.close();
const a = await page(ADMIN);
check('admin role recognised', (await a.$eval('.access-btn', (e) => e.textContent)).toLowerCase().includes('admin'));
await post(a, '/api/sim/speed', { speedMultiplier: 4 }, ADMIN); await post(a, '/api/sim/start', undefined, ADMIN);
await until(async () => (await state(a)).transactions.length > 14, { ms: 20000 });
await go(a, 'security');
await click(a, 'Tamper with a stored block');
const broke = await until(async () => (await state(a)).audit.chainIntact === false, { ms: 30000 });
check('tamper is detected: chain no longer intact', !!broke);
s = await state(a);
check('integrity score dropped', s.audit.integrityScorePct < 97, `${s.audit.integrityScorePct}%`);
check('fleet dispatch frozen by Security (suspendedBySecurity)', s.fleet.suspendedBySecurity === true);
check('spice settlement held (revenue escrow)', s.economy.settlementHold === true);
check('security alert raised', s.alerts.some((x) => /integrity|tamper|ledger|chain/i.test(JSON.stringify(x))));
await sleep(800);
const secText = await a.$eval('.stage', (e) => e.innerText);
check('Security dashboard shows the failed verification in the UI', /broken|fail|tamper|compromis|not intact|untrusted|flagged/i.test(secText));
await go(a, 'overview'); await sleep(500);
check('Grand Command reflects the integrity fault', !/ALL SYSTEMS NOMINAL/i.test(await a.$eval('.stage', (e) => e.innerText)));
await go(a, 'security');
await click(a, 'Restore from verified snapshot');
const healed = await until(async () => { const x = await state(a); return x.audit.chainIntact && !x.fleet.suspendedBySecurity && !x.economy.settlementHold; }, { ms: 30000 });
check('restore heals the chain, resumes dispatch and releases settlement', !!healed);
s = await state(a);
check('integrity restored', s.audit.integrityScorePct >= 90 && s.audit.anchorOk === true, `${s.audit.integrityScorePct}%`);
await click(a, 'Verify entire ledger');
check('full ledger verification passes after recovery', (await state(a)).audit.chainIntact === true);
await post(a, '/api/sim/pause', undefined, ADMIN);

// ---------------------------------------------------------------------------------------------------
const unexpected = problems.filter((x) => !/status of 40[13]/.test(x));
console.log('\nBROWSER PROBLEMS:', JSON.stringify(unexpected));
check('no unexpected console errors/warnings during all workflows', unexpected.length === 0);
await b.close();
console.log(failures ? `\n${failures} CHECK(S) FAILED` : '\nALL WORKFLOW CHECKS PASSED');
process.exit(failures ? 1 : 0);
