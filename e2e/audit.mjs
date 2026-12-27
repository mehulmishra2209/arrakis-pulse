// Functional, accessibility and responsive audit of every page, run in a real browser against the production server.
// Needs E2E_BASE_URL (set by e2e/run.mjs). Checks the data in the engine visuals against /api/state.
import { ADMIN, BASE, OP, getState, launchBrowser, openPage, post, sleep } from './lib.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { if (ok) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}${detail ? ' :: ' + detail : ''}`); } };
const problems = [];
const MODS = [
  ['overview', 'Grand Command'], ['spice', 'Spice Economy'], ['sandworm', 'Sandworm Watch'],
  ['water', 'Water Control'], ['security', 'Ledger Security'], ['pathfinding', 'Route Command'],
];
const HERO = { spice: '.hero-spice', sandworm: '.hero-worm', water: '.hero-water', security: '.hero-sec' };
const b = await launchBrowser();
const go = async (p, m) => { await p.evaluate((m) => (location.hash = '/' + m), m); await sleep(700); };
const btn = (p, text) => p.evaluateHandle((t) => [...document.querySelectorAll('button')].find((x) => t.split('|').some((w) => x.textContent.trim().toLowerCase().includes(w))), text);

try {
  // ---------------------------------------------------------------- A. routing, titles, identity
  const p = await openPage(b, { query: '?intro=0', viewport: { width: 1600, height: 900 }, problems });
  await sleep(1500);
  await post(p, '/api/sim/pause');
  for (const [id, label] of MODS) {
    const i = MODS.findIndex((m) => m[0] === id);
    await (await p.$(`.rail li:nth-child(${i + 1}) .rail-btn`)).click();
    await sleep(500);
    const r = await p.evaluate(() => ({ hash: location.hash, h1: document.querySelector('.top-title h1')?.textContent, title: document.title, mod: document.querySelector('.app').dataset.module, cur: document.querySelector('.rail-btn[aria-current="page"]')?.textContent, ident: !!document.querySelector('.identity'), main: document.querySelector('main')?.getAttribute('aria-label') }));
    check(`nav: rail button opens ${id} (hash, heading, document title, aria-current, main landmark)`, r.hash === `#/${id}` && r.h1 === label && r.title.startsWith(label) && r.mod === id && !!r.cur && r.main === label, JSON.stringify(r));
    check(`identity: ${id} has its own environment layer`, r.ident);
  }
  for (let i = 1; i <= 6; i++) { await p.keyboard.press(String(i)); await sleep(350); check(`hotkey ${i} opens ${MODS[i - 1][0]}`, (await p.evaluate(() => location.hash)) === `#/${MODS[i - 1][0]}`); }
  await p.evaluate(() => (location.hash = '/nonsense')); await sleep(400);
  check('unknown route falls back to Grand Command', (await p.$eval('.top-title h1', (e) => e.textContent)) === 'Grand Command');

  // ---------------------------------------------------------------- B. engine visuals carry the real state
  const st = await getState(p);
  await go(p, 'spice');
  let r = await p.evaluate(() => ({ zones: document.querySelectorAll('.spice-field [data-zone]').length, locked: [...document.querySelectorAll('.spice-field [data-zone][data-locked]')].map((e) => e.dataset.zone), tags: document.querySelectorAll('.fld-tag').length, crawlers: document.querySelectorAll('.spice-field g > rect').length, label: document.querySelector('.spice-field').getAttribute('aria-label') }));
  check('spice field: one marked field per zone', r.zones === st.zones.length, `${r.zones} vs ${st.zones.length}`);
  check('spice field: hazard-locked zones are exactly the locked ones in state', JSON.stringify(r.locked.sort()) === JSON.stringify(st.zones.filter((z) => z.status === 'HAZARD_LOCK').map((z) => z.id).sort()));
  check('spice field: one labelled mark per zone and per crawler', r.tags === st.zones.length && r.crawlers >= st.harvesters.length, JSON.stringify(r));
  check('spice field: live output in the accessible description equals state', r.label.includes(Math.round(st.spiceYieldKgHr).toLocaleString('en-US')), r.label);
  await go(p, 'sandworm');
  r = await p.evaluate(() => ({ rows: document.querySelectorAll('.waterfall [data-sensor]').length, cells: [...document.querySelectorAll('.waterfall [data-sensor]')].map((g) => g.querySelectorAll('rect').length), worms: document.querySelectorAll('.wf-worm').length, text: document.querySelector('.hero-worm .note').textContent }));
  check('waterfall: one row per seismic sensor', r.rows === st.sandworm.sensors.length, `${r.rows}`);
  check('waterfall: one cell per stored reading', JSON.stringify(r.cells) === JSON.stringify(st.sandworm.sensors.map((s) => s.history.length)));
  check('waterfall: one track per worm; threat index equals state', r.worms === st.sandworm.worms.length && r.text.includes(`Threat index ${st.sandworm.threatIndex}/100`), r.text.slice(0, 120));
  await go(p, 'water');
  r = await p.evaluate(() => ({ flows: Object.fromEntries([...document.querySelectorAll('.water-flow [data-flow]')].map((g) => [g.dataset.flow, g.querySelector('.wf-num').textContent])), pct: document.querySelector('.wf-pct').textContent }));
  const bd = st.water.breakdown, f0 = (v) => Math.round(Math.abs(v)).toLocaleString('en-US') + ' L/h';
  check('water flow: inflow bands equal the engine breakdown', r.flows['Vaporators'] === f0(bd.vaporatorsLph) && r.flows['Stillsuit reclaim'] === f0(bd.stillsuitReclaimLph), JSON.stringify(r.flows));
  check('water flow: outflow bands equal the engine breakdown', r.flows['Crawler cooling'] === f0(bd.harvesterCoolingDrawLph) && r.flows['Population'] === f0(bd.populationDrawLph) && r.flows['Evaporation & seepage'] === f0(bd.evaporationLossLph), JSON.stringify(r.flows));
  check('water flow: reserve percentage equals state', r.pct === `${(Math.round(st.water.reservePct * 10) / 10).toFixed(1)}%`, r.pct);
  await go(p, 'security');
  r = await p.evaluate(() => ({ n: document.querySelectorAll('.chain .cn').length, last: document.querySelector('.chain .cn:last-child')?.dataset.index, statuses: [...document.querySelectorAll('.chain .cn')].map((e) => e.dataset.status) }));
  const tail = st.transactions.slice(-14);
  check('ledger chain: shows the newest blocks, oldest first', r.n === tail.length && r.last === String(tail[tail.length - 1].index), JSON.stringify({ n: r.n, last: r.last }));
  check('ledger chain: node statuses equal the ledger', JSON.stringify(r.statuses) === JSON.stringify(tail.map((t) => t.status)));
  check('ledger grid is unharmed by the chain strip (blocks are small squares)', await p.evaluate(() => { const e = document.querySelector('.chain-strip .blk'); if (!e) return false; const bb = e.getBoundingClientRect(); return bb.width < 30 && bb.height < 40; }));
  for (const [m, sel] of Object.entries(HERO)) {
    await go(p, m);
    check(`provenance: the ${m} hero is labelled SIMULATED`, await p.$eval(sel, (e) => /SIMULATED/.test(e.textContent)));
  }

  // ---------------------------------------------------------------- C. simulation controls and permissions
  await go(p, 'overview');
  const run = async () => (await getState(p)).running;
  const clickTop = async (label) => { const h = await btn(p, label); await h.asElement().click(); await sleep(500); };
  await clickTop('resume|start'); await sleep(300);
  check('Resume starts the simulation', (await run()) === true);
  await clickTop('pause'); await sleep(300);
  check('Pause stops it', (await run()) === false);
  const t0 = (await getState(p)).clock.tick;
  await clickTop('step'); await sleep(400);
  check('Step advances exactly one tick while paused', (await getState(p)).clock.tick === t0 + 1);
  for (const sp of [2, 4, 1]) {
    const h = await p.evaluateHandle((s) => [...document.querySelectorAll('.top-controls .seg button')].find((x) => x.textContent.trim() === `${s}×`), sp);
    await h.asElement().click(); await sleep(400);
    check(`speed ${sp}× is applied by the server`, (await getState(p)).speedMultiplier === sp);
  }
  check('operator: the Reset button is disabled and explains why (admin only)', await p.evaluate(() => { const x = [...document.querySelectorAll('.top-controls button')].find((e) => /reset/i.test(e.textContent)); return !!x?.disabled && /admin/i.test(x.title); }));
  check('operator: the server refuses reset with 403', (await p.evaluate(async (tok) => (await fetch('/api/sim/reset', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: '{}' })).status, OP)) === 403);
  check('operator: the server refuses the red-team tamper endpoint with 403', (await post(p, '/api/security/inject', { kind: 'tamper' })) === 403);
  // scenario activation
  await (await p.$('.scn-btn')).click(); await sleep(400);
  check('scenario dialog opens and focus moves into it', await p.evaluate(() => !!document.querySelector('[role=dialog]')?.contains(document.activeElement)));
  const card = await btn(p, 'worm incursion'); await card.asElement().click();
  const apply = await btn(p, 'apply scenario'); await apply.asElement().click(); await sleep(700);
  check('scenario: Worm Incursion is activated on the server and the dialog closes', (await getState(p)).scenario === 'worm_incursion' && !(await p.$('[role=dialog]')));
  check('scenario: the top bar shows the active scenario', (await p.$eval('.scn-btn strong', (e) => e.textContent)) === 'Worm Incursion');

  // ---------------------------------------------------------------- D. dialogs: focus trap, escape, focus return
  const access = await p.$('.access-btn');
  await access.focus(); await access.click(); await sleep(400);
  check('access dialog: focus starts inside the dialog', await p.evaluate(() => document.querySelector('[role=dialog]').contains(document.activeElement)));
  let inside = true;
  for (let i = 0; i < 14; i++) { await p.keyboard.press('Tab'); inside = inside && (await p.evaluate(() => document.querySelector('[role=dialog]').contains(document.activeElement))); }
  check('access dialog: Tab cycles within the dialog (14 presses)', inside);
  inside = true;
  for (let i = 0; i < 6; i++) { await p.keyboard.down('Shift'); await p.keyboard.press('Tab'); await p.keyboard.up('Shift'); inside = inside && (await p.evaluate(() => document.querySelector('[role=dialog]').contains(document.activeElement))); }
  check('access dialog: Shift+Tab cycles within the dialog', inside);
  await p.keyboard.press('Escape'); await sleep(300);
  check('Escape closes the dialog and focus returns to the control that opened it', !(await p.$('[role=dialog]')) && (await p.evaluate(() => document.activeElement?.classList.contains('access-btn'))));
  // alerts drawer
  await (await p.$('.bell')).click(); await sleep(400);
  check('alert drawer opens', !!(await p.$('[role=dialog]')));
  const ackAll = await btn(p, 'acknowledge all');
  if (await p.evaluate((h) => h && !h.disabled, ackAll)) { await ackAll.asElement().click(); await sleep(600); }
  check('Acknowledge all leaves no open alert', (await getState(p)).alerts.every((a) => a.acknowledged));
  await p.keyboard.press('Escape'); await sleep(200);

  // ---------------------------------------------------------------- E. keyboard path and skip link
  const kb = await openPage(b, { query: '?intro=0', viewport: { width: 1600, height: 900 }, problems });
  await sleep(1200);
  await kb.keyboard.press('Tab');
  check('keyboard: the first Tab stop is the skip link', await kb.evaluate(() => document.activeElement?.classList.contains('skip-link')));
  await kb.keyboard.press('Enter'); await sleep(200);
  check('keyboard: the skip link moves focus to the main region', await kb.evaluate(() => document.activeElement?.id === 'main'));
  await kb.close();
  await p.evaluate(() => { document.activeElement?.blur(); });
  await p.keyboard.press('Tab'); await p.keyboard.press('Tab');
  const focusStyle = await p.evaluate(() => { const s = getComputedStyle(document.activeElement); return { tag: document.activeElement.tagName, outline: s.outlineStyle, w: s.outlineWidth }; });
  check('keyboard: the focused control shows a visible outline', focusStyle.outline !== 'none' && parseFloat(focusStyle.w) >= 1.5, JSON.stringify(focusStyle));
  const unlabelled = await p.evaluate(() => [...document.querySelectorAll('button, [role=button], input, select')].filter((e) => !(e.getAttribute('aria-label') || e.textContent.trim() || e.getAttribute('title') || e.labels?.length) && e.offsetParent !== null).length);
  check('semantics: every visible control has an accessible name', unlabelled === 0, String(unlabelled));
  for (const [id] of MODS) {
    await go(p, id);
    const bad = await p.evaluate(() => [...document.querySelectorAll('svg[role=img]')].filter((s) => !s.getAttribute('aria-label')).length);
    check(`semantics: every ${id} graphic that claims role=img has a text description`, bad === 0, String(bad));
  }

  // ---------------------------------------------------------------- F. ledger inspection (admin) and recovery
  const pa = await b.newPage(); pa.on('pageerror', (e) => problems.push('[pageerror] ' + e.message)); await pa.setViewport({ width: 1600, height: 900 });
  await pa.goto(`${BASE}/?intro=0#access=${ADMIN}`, { waitUntil: 'domcontentloaded' }); await pa.waitForSelector('.top-clock'); await sleep(1500);
  await go(pa, 'security'); await post(pa, '/api/sim/pause');
  const row = await pa.$('table.ledger tbody tr'); await row.click(); await sleep(400);
  check('ledger: selecting a block shows its hashes and signature', await pa.$eval('.block-detail', (e) => /hash/i.test(e.textContent) && e.textContent.length > 60));
  const tamper = await btn(pa, 'tamper with a stored block'); await tamper.asElement().click(); await sleep(900);
  let sa = await getState(pa);
  check('security: tampering is detected (chain broken or a block marked tampered)', !sa.audit.chainIntact || sa.audit.tamperedCount > 0);
  check('security: the chain strip shows the failure', await pa.evaluate(() => !!document.querySelector('.cn.st-tampered, .cn.unlinked')) || sa.transactions.slice(-14).every((t) => t.status !== 'TAMPERED'));
  const restore = await btn(pa, 'restore from verified snapshot'); await restore.asElement().click(); await sleep(900);
  sa = await getState(pa);
  check('recovery: restore returns the chain to intact', sa.audit.chainIntact && sa.audit.tamperedCount === 0, JSON.stringify({ i: sa.audit.chainIntact, t: sa.audit.tamperedCount }));
  // reset as admin: two-step confirmation
  await post(pa, '/api/sim/step'); await sleep(300);
  const rb = async () => (await pa.evaluateHandle(() => [...document.querySelectorAll('.top-controls button')].find((e) => /reset/i.test(e.textContent)))).asElement();
  await (await rb()).click(); await sleep(250);
  check('admin reset: the first click only asks for confirmation', /confirm/i.test(await pa.evaluate(() => [...document.querySelectorAll('.top-controls button')].find((e) => /reset|confirm/i.test(e.textContent)).textContent)) && (await getState(pa)).clock.tick > 0);
  await (await rb()).click(); await sleep(900);
  check('admin reset: the second click resets the simulation to its baseline', (await getState(pa)).clock.tick === 0);
  await pa.close();

  // ---------------------------------------------------------------- G. connection loss and recovery
  await go(p, 'overview');
  const off = await b.newPage(); off.on('pageerror', (e) => problems.push('[pageerror] ' + e.message));
  let down = true;
  await off.setRequestInterception(true);
  off.on('request', (rq) => (down && rq.url().includes('/api/') ? rq.abort('connectionrefused') : rq.continue()));
  await off.setViewport({ width: 1400, height: 900 });
  await off.goto(`${BASE}/?intro=0`, { waitUntil: 'domcontentloaded' }); await sleep(3500);
  check('error state: an unreachable server shows a visible banner, not a blank page', await off.evaluate(() => /connect|lost|reconnect/i.test(document.querySelector('.banner')?.textContent ?? '')));
  down = false; await sleep(15000);
  check('recovery: once the server is reachable the app loads state by itself', await off.evaluate(() => !!document.querySelector('.top-clock strong') && !document.querySelector('.splash')));
  await off.close();
  const viewer = await b.newPage(); viewer.on('pageerror', (e) => problems.push('[pageerror] ' + e.message)); await viewer.setViewport({ width: 1600, height: 900 });
  await viewer.goto(`${BASE}/?intro=0`, { waitUntil: 'domcontentloaded' }); await viewer.waitForSelector('.top-clock'); await sleep(1200);
  check('viewer: the read-only banner is shown and every simulation control is disabled', await viewer.evaluate(() => !!document.querySelector('.banner.info') && [...document.querySelectorAll('.top-controls button')].every((e) => e.disabled)));
  await viewer.close();

  // ---------------------------------------------------------------- H. tablet and narrow layouts
  const sizes = [[768, 1024], [820, 1180], [834, 1112], [900, 1200], [1024, 768], [1024, 1366]];
  for (const [w, h] of sizes) {
    const t = await openPage(b, { query: '?intro=0', viewport: { width: w, height: h }, problems });
    await sleep(1200);
    let overflow = [], dockBad = [], heroBad = [];
    for (const [id] of MODS) {
      await go(t, id);
      const m = await t.evaluate((sel) => {
        const de = document.documentElement;
        const dock = document.querySelector('.scene-dock').getBoundingClientRect();
        const hero = sel ? document.querySelector(sel) : null;
        const hb = hero?.getBoundingClientRect();
        return { sw: de.scrollWidth, iw: innerWidth, dockH: Math.round(dock.height), dockR: Math.round(dock.right), heroOk: hb ? hb.left >= 0 && hb.right <= innerWidth + 1 && hb.width > 200 : true, bar: Math.round(document.querySelector('.topbar').getBoundingClientRect().height) };
      }, HERO[id]);
      if (m.sw > m.iw + 1) overflow.push(`${id}:${m.sw}>${m.iw}`);
      if (w <= 1180 && (m.dockH > 60 || m.dockR > m.iw)) dockBad.push(`${id}:${m.dockH}`);
      if (!m.heroOk) heroBad.push(id);
    }
    check(`tablet ${w}x${h}: no page scrolls sideways`, overflow.length === 0, overflow.join(' '));
    check(`tablet ${w}x${h}: the scene dock is a compact control that stays on screen`, w > 1180 || dockBad.length === 0, dockBad.join(' '));
    check(`tablet ${w}x${h}: engine visuals fit the viewport`, heroBad.length === 0, heroBad.join(' '));
    if (w <= 1180) {
      const tog = await t.$('.dock-toggle');
      await tog.click(); await sleep(300);
      check(`tablet ${w}x${h}: the dock expands, and its scene buttons work`, await (async () => { const h2 = await btn(t, 'desert'); await h2.asElement().click(); await sleep(400); return (await t.$eval('.app', (e) => e.dataset.scene)) === 'desert'; })());
      const tapSize = await t.evaluate(() => [...document.querySelectorAll('.rail-btn')].map((e) => Math.min(e.getBoundingClientRect().width, e.getBoundingClientRect().height)));
      check(`tablet ${w}x${h}: navigation targets are at least 40 px`, tapSize.every((v) => v >= 40), JSON.stringify(tapSize));
    }
    await t.close();
  }

  // page transitions must not widen the page while they play (a sideways shake once did, and phones zoomed out)
  const ph = await openPage(b, { query: '?intro=0', viewport: { width: 390, height: 844, isMobile: true, hasTouch: true }, problems });
  await sleep(1200);
  const wide = [];
  for (const [id] of MODS) {
    await ph.evaluate((m) => (location.hash = '/' + m), id);
    for (const ms of [60, 120, 150, 200, 250]) { await sleep(ms); const o = await ph.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]); if (o[0] > o[1] + 1) wide.push(`${id}@${ms}:${o[0]}/${o[1]}`); }
    await sleep(500);
  }
  check('phone 390: no page transition ever widens the page while it plays', wide.length === 0, wide.join(' '));
  await ph.close();

  // ---------------------------------------------------------------- I. reduced motion, effects budget
  const rm = await b.newPage(); rm.on('pageerror', (e) => problems.push('[pageerror] ' + e.message));
  await rm.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]); await rm.setViewport({ width: 1400, height: 900 });
  await rm.goto(`${BASE}/?intro=0#access=${OP}`, { waitUntil: 'domcontentloaded' }); await rm.waitForSelector('.top-clock'); await sleep(1500);
  for (const [id] of MODS) {
    await go(rm, id); await sleep(300);
    const anim = await rm.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations === Infinity).length);
    check(`reduced motion: ${id} runs no infinite animation`, anim === 0, String(anim));
  }
  check('reduced motion: effects default to off', (await rm.$eval('.app', (e) => e.dataset.fx)) === 'off');
  await rm.close();
  const fxp = await openPage(b, { query: '?intro=0&fx=full', viewport: { width: 1400, height: 900 }, problems });
  await sleep(1500); await go(fxp, 'water');
  const infinite = await fxp.evaluate(() => document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations === Infinity).length);
  check('effects budget: a page with full effects keeps its infinite animations below 40 (CSS only, no JS loop)', infinite < 40, String(infinite));
  await fxp.evaluate(() => [...document.querySelectorAll('.scene-dock button')].find((x) => x.textContent.trim().toLowerCase() === 'lite').click());
  await sleep(500);
  check('FX lite switches the page-identity layer animations off', await fxp.evaluate(() => getComputedStyle(document.querySelector('.identity'), '::before').animationName === 'none'));
  await fxp.close();
  await p.close();
} finally { await b.close(); }

const errs = problems.filter((x) => !/Failed to load resource|net::ERR|ERR_INTERNET_DISCONNECTED|status of 40[13]|status of 429/.test(x));
check('no console errors or page errors during the whole audit', errs.length === 0, errs.slice(0, 4).join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
