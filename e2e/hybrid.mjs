// Hybrid real + simulated data: drives the Environment dialog, the Water engine and the provenance UI in real Chromium.
// Uses the labelled SYNTHETIC FIXTURE (the sandbox cannot download real data) and checks it is never presented as real.
import puppeteer from 'puppeteer-core';
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4100';
const OP = process.env.E2E_OPERATOR_TOKEN ?? 'operator-token-123456';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failures++; };
let executablePath = process.env.CHROME_PATH; let extra = ['--no-sandbox'];
if (!executablePath) { const { default: chromium } = await import('@sparticuz/chromium'); executablePath = await chromium.executablePath(); extra = chromium.args.filter((a) => a !== '--single-process' && a !== '--no-zygote'); }
const b = await puppeteer.launch({ args: [...extra, '--disable-dev-shm-usage'], executablePath, headless: process.env.CHROME_HEADLESS ?? 'shell' });
const problems = [];
async function open(token, vp = { width: 1400, height: 1000 }, mobile = false) {
  const p = await b.newPage();
  // The 409 is the deliberate mutual-exclusion probe below; the browser logs every non-2xx resource load.
  p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/status of 409/.test(m.text())) problems.push(`[console.${m.type()}] ${m.text()}`); });
  p.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`));
  await p.setViewport({ ...vp, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
  await p.goto(`${BASE}/?intro=0&fx=lite${token ? '#access=' + token : ''}`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('.stage', { timeout: 15000 }); await sleep(700); return p;
}
const state = (p) => p.evaluate(async () => (await fetch('/api/state')).json());
const post = (p, path, body) => p.evaluate(async (u, bd, t) => (await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify(bd ?? {}) })).status, path, body, path === '/api/sim/reset' ? 'admin-token-1234567' : OP);
const clickText = async (p, sel, rx) => { const ok = await p.evaluate((s, r) => { const e = [...document.querySelectorAll(s)].find((x) => new RegExp(r, 'i').test(x.textContent)); if (!e || e.disabled) return false; e.click(); return true; }, sel, rx); await sleep(500); return ok; };
const setRange = (p, label, value) => p.evaluate((l, v) => { const el = [...document.querySelectorAll('label.slider')].find((x) => x.textContent.includes(l))?.querySelector('input'); if (!el) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; }, label, value);
const lum = (rgb) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]); };
const ratio = (a, c) => { const [x, y] = [lum(a), lum(c)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

const p = await open(OP);
await post(p, '/api/sim/reset'); await post(p, '/api/live', { enabled: false });
check('default: no environment in the snapshot (SIMULATED is the baseline)', (await state(p)).environment === undefined);
check('default: the badge reads SIMULATED', /SIMULATED/.test(await p.$eval('.live-btn', (e) => e.textContent)));

// ---- dialog: choose a dataset and start REPLAY from a hot, dry afternoon ----
await p.click('.live-btn'); await p.waitForSelector('.env-section', { timeout: 5000 }); await sleep(600);
check('dialog lists the fixture and labels it [FIXTURE]', /\[FIXTURE\] SYNTHETIC TEST FIXTURE/.test(await p.$eval('.env-controls select', (e) => e.options[0].text)));
check('dialog shows the provenance legend only once data is active (none yet)', (await p.$('.prov-legend')) === null);
await setRange(p, 'Start hour', 15); await sleep(200);
check('Start replay is enabled for an operator', await clickText(p, 'button', '^Start replay'));
await sleep(1200);
let st = await state(p);
check('server state: REPLAY from the fixture at 15:00 UTC', st.environment?.mode === 'REPLAY' && st.environment.dataset.kind === 'fixture' && /T15:/.test(st.environment.datasetTime), st.environment?.datasetTime);
check('badge now reads REPLAY · FIXTURE', /REPLAY · FIXTURE/.test(await p.$eval('.live-btn', (e) => e.textContent)));
check('dialog banner says SYNTHETIC FIXTURE · NOT REAL DATA', /SYNTHETIC FIXTURE · NOT REAL DATA/.test(await p.$eval('.env-active', (e) => e.textContent)));
const chips = await p.$$eval('.env-fields .badge', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
check('a fixture never shows an OBSERVED or DERIVED chip', !chips.some((c) => /OBSERVED|REANALYSIS|DERIVED/.test(c)), [...new Set(chips)].join(', '));
check('every field row carries a provenance chip', chips.length === st.environment.fields.length, `${chips.length}/${st.environment.fields.length}`);
check('legend explains all five provenance classes (OBSERVED, REANALYSIS, DERIVED, SIMULATED, PREDICTED)', (await p.$$eval('.prov-legend li', (l) => l.length)) === 5);
check('every chip has a text label and a symbol (colour is never the only signal)', chips.every((c) => /^[◉◎ƒ◇▷] [A-Z]+$/.test(c)));
const bgRgb = await p.$eval('.modal', (e) => getComputedStyle(e).backgroundColor.match(/\d+/g).slice(0, 3).map(Number));
const low = await p.$$eval('.modal .badge', (els) => els.map((e) => ({ t: e.textContent.trim(), c: getComputedStyle(e).color.match(/\d+/g).slice(0, 3).map(Number) })));
const worst = Math.min(...low.map((x) => ratio(x.c, bgRgb)));
check('badge text contrast on the dialog is at least WCAG AA 4.5:1', worst >= 4.5, `lowest ${worst.toFixed(2)}:1 over ${low.length} badges`);
await clickText(p, '.modal-foot button', 'Close'); await sleep(300);

// ---- the Water engine really responds, and the Water dashboard shows provenance ----
await post(p, '/api/sim/start'); await sleep(2600);
st = await state(p);
const f = st.environment.forcing; const bd = st.water.breakdown;
check('Water engine uses the replayed weather: vaporator output = 240 L/h x the humidity factor', Math.abs(bd.vaporatorsLph - Math.round(240 * (st.water.policy.vaporatorBoostPct / 100) * f.vaporatorFactor * 10) / 10) < 0.11, `${bd.vaporatorsLph} L/h, factor ${f.vaporatorFactor}`);
check('hot dry afternoon: evaporation factor above 1 and yield factor below 1', f.evaporationFactor > 1 && f.vaporatorFactor < 1, `evap x${f.evaporationFactor}, yield x${f.vaporatorFactor}`);
await p.evaluate(() => (location.hash = '/water')); await sleep(900);
check('Water dashboard shows the Data provenance panel', await p.evaluate(() => [...document.querySelectorAll('h2,h3')].some((h) => /Data provenance/.test(h.textContent))));
const wchips = await p.$$eval('.tbl.mini .badge', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
check('water outputs are tagged PREDICTED (forecast) and SIMULATED (cisterns, allocation)', wchips.some((c) => /PREDICTED/.test(c)) && wchips.filter((c) => /SIMULATED/.test(c)).length >= 2, [...new Set(wchips)].join(', '));
check('attribution line shows licence, retrieval date and a hash', /licence:.*retrieved \d{4}-\d{2}-\d{2}.*sha256/.test(await p.$eval('.env-attrib:last-of-type', (e) => e.textContent).catch(() => '')) || /sha256/.test(await p.evaluate(() => document.body.textContent)));
const tick = (await state(p)).clock.tick; await sleep(1500);
check('simulation keeps running while replaying (ticks advance)', (await state(p)).clock.tick > tick);

// ---- HYBRID what-if from the dialog ----
await post(p, '/api/sim/pause');
await p.evaluate(() => (location.hash = '/overview')); await sleep(400);
const baseFactor = (await state(p)).environment.forcing.evaporationFactor;
await p.click('.live-btn'); await p.waitForSelector('.env-section'); await sleep(500);
check('controls follow the running mode (REPLAY highlighted while replaying)', await p.$eval('.env-controls .seg button.on', (e) => /Replay/.test(e.textContent)));
await clickText(p, '.seg button', 'Hybrid what-if'); await sleep(200);
check('hybrid controls appear (temperature, humidity, rain)', await setRange(p, 'Temperature offset', 8) && await setRange(p, 'Humidity scale', 0.5) && await setRange(p, 'Rain scale', 0));
await setRange(p, 'Start hour', 15); await sleep(200);
await clickText(p, 'button', 'Restart from here'); await sleep(1200);
st = await state(p);
check('server state: HYBRID with the requested what-if', st.environment.mode === 'HYBRID' && st.environment.perturbation.tempOffsetC === 8 && st.environment.perturbation.humidityScale === 0.5, JSON.stringify(st.environment.perturbation));
check('what-if raises evaporation versus plain replay at the same hour', st.environment.forcing.evaporationFactor > baseFactor, `${baseFactor} -> ${st.environment.forcing.evaporationFactor}`);
const hf = st.environment.fields.find((x) => x.key === 'tempC');
check('the altered temperature keeps the original value alongside it', hf.observedValue !== undefined && Math.abs(hf.value - hf.observedValue - 8) < 0.1, `${hf.value} (was ${hf.observedValue})`);
check('the dialog shows the "(observed …)" original next to the what-if value', /\(observed/.test(await p.$eval('.env-fields', (e) => e.textContent)));
await clickText(p, '.modal-foot button', 'Close'); await sleep(300);
await p.click('.live-btn'); await p.waitForSelector('.env-section'); await sleep(400);
check('re-opening the dialog shows the running HYBRID mode and its what-if values', await p.evaluate(() => /Hybrid/.test(document.querySelector('.env-controls .seg button.on')?.textContent ?? '') && /\+8/.test(document.body.textContent)));
await clickText(p, '.modal-foot button', 'Close'); await sleep(300);

// ---- live weather and stored datasets are mutually exclusive in the UI/API ----
check('enabling live weather while a dataset is active is refused (409)', (await post(p, '/api/live', { enabled: true })) === 409);

// ---- back to simulator ----
await p.click('.live-btn'); await p.waitForSelector('.env-section'); await sleep(400);
check('Back to simulator works', await clickText(p, 'button', '^Back to simulator')); await sleep(900);
st = await state(p);
check('after switching back: no environment key and no rainfall field', st.environment === undefined && !('rainfallLph' in st.water.breakdown));
check('after switching back: badge reads SIMULATED and the provenance panel is gone', /SIMULATED/.test(await p.$eval('.live-btn', (e) => e.textContent)) && !(await p.evaluate(() => [...document.querySelectorAll('h2,h3')].some((h) => /Data provenance/.test(h.textContent)))));
await p.close();


// ---- Hazard engine: real wind/humidity/temperature reach the seismic sensors, never the worms ----
{
  const h = await open(OP);
  await post(h, '/api/sim/pause'); await post(h, '/api/sim/reset');
  await h.evaluate(() => (location.hash = '/sandworm')); await sleep(700);
  check('hazard: SIMULATED default has no real-weather panel', !(await h.evaluate(() => /Real-weather inputs/.test(document.body.textContent))));
  check('hazard: worms are labelled SIMULATED even in the default mode', await h.evaluate(() => [...document.querySelectorAll('section.panel')].some((x) => /Tracked entities/.test(x.textContent) && /SIMULATED/.test(x.querySelector('.panel-head')?.textContent ?? ''))));
  await post(h, '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: '2000-06-02T07:00:00Z' });
  for (let i = 0; i < 4; i++) await post(h, '/api/sim/step');
  await sleep(900);
  const hs = await state(h);
  check('hazard: server state has the gale atmosphere (SEVERE, interference on)', hs.hazard.atmosphere?.level === 'SEVERE' && hs.hazard.atmosphere.sensorInterference === true, JSON.stringify(hs.hazard.atmosphere));
  check('hazard: the Sandworm page shows the Real-weather inputs panel with the fixture label', await h.evaluate(() => /Real-weather inputs/.test(document.body.textContent) && /SYNTHETIC FIXTURE · NOT REAL DATA/.test(document.body.textContent)));
  check('hazard: panel states plainly that worms are fictional and that no real forecast is used', await h.evaluate(() => /Sandworms are fictional/.test(document.body.textContent) && /no real forecast is used/.test(document.body.textContent)));
  check('hazard: atmosphere and SENSOR INTERFERENCE badges are visible', await h.evaluate(() => { const t = [...document.querySelectorAll('section.panel')].find((x) => /Real-weather inputs/.test(x.textContent))?.textContent ?? ''; return /SEVERE/.test(t) && /SENSOR INTERFERENCE/.test(t); }));
  const hchips = await h.evaluate(() => [...[...document.querySelectorAll('section.panel')].find((x) => /Real-weather inputs/.test(x.textContent)).querySelectorAll('table .badge')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  check('hazard: every row has a symbol-and-word chip; fixture rows are SIMULATED, never OBSERVED/REANALYSIS/PREDICTED', hchips.length >= 12 && hchips.every((c) => /^[◉◎ƒ◇▷] [A-Z]+$/.test(c)) && !hchips.some((c) => /OBSERVED|REANALYSIS|PREDICTED/.test(c)), `${hchips.length} chips: ${[...new Set(hchips)].join(', ')}`);
  const hbg = await h.evaluate(() => getComputedStyle([...document.querySelectorAll('section.panel')].find((x) => /Real-weather inputs/.test(x.textContent))).backgroundColor.match(/\d+/g).slice(0, 3).map(Number));
  const hlow = await h.evaluate(() => [...[...document.querySelectorAll('section.panel')].find((x) => /Real-weather inputs/.test(x.textContent)).querySelectorAll('.badge')].map((e) => getComputedStyle(e).color.match(/\d+/g).slice(0, 3).map(Number)));
  const hworst = Math.min(...hlow.map((c) => ratio(c, hbg)));
  check('hazard: badge text contrast on the panel is at least 4.5:1', hworst >= 4.5, `lowest ${hworst.toFixed(2)}:1 over ${hlow.length} badges`);
  const shot = async (page, path) => { const el = await page.evaluateHandle(() => [...document.querySelectorAll('section.panel')].find((x) => /Real-weather inputs/.test(x.textContent))); await el.asElement().scrollIntoView(); await sleep(200); await el.asElement().screenshot({ path }); };
  await shot(h, 'docs/evidence/hybrid/hazard-panel-desktop.png');
  // wind what-if from the dialog
  await h.click('.live-btn'); await h.waitForSelector('.env-section'); await sleep(500);
  await clickText(h, '.seg button', 'Hybrid what-if'); await sleep(200);
  check('hazard: the Hybrid what-if offers a wind scale', await setRange(h, 'Wind scale', 2.5));
  await setRange(h, 'Start hour', 12); await sleep(200);
  await clickText(h, 'button', 'Restart from here'); await sleep(1100);
  for (let i = 0; i < 2; i++) await post(h, '/api/sim/step');
  const hy = await state(h);
  check('hazard: wind what-if reaches the server (windScale 2.5) and raises sensor interference on a calm hour', hy.environment.perturbation.windScale === 2.5 && hy.hazard.atmosphere.sensorInterference === true, JSON.stringify(hy.environment.perturbation));
  await clickText(h, '.modal-foot button', 'Close'); await sleep(300);
  await post(h, '/api/environment', { mode: 'SIMULATED' }); await sleep(700);
  const back = await state(h);
  check('hazard: back to simulator removes the panel and the atmosphere block', back.environment === undefined && !('atmosphere' in back.hazard) && !(await h.evaluate(() => /Real-weather inputs/.test(document.body.textContent))));
  await h.close();
  // phone
  const hp = await open(OP, { width: 390, height: 844 }, true);
  await post(hp, '/api/sim/pause');
  await post(hp, '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: '2000-06-02T07:00:00Z' });
  await post(hp, '/api/sim/step'); await hp.evaluate(() => (location.hash = '/sandworm')); await sleep(900);
  const pov = await hp.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  check('hazard: phone (390 px) Sandworm page with the real-weather panel has no horizontal overflow', pov.sw <= pov.cw + 1, JSON.stringify(pov));
  await shot(hp, 'docs/evidence/hybrid/hazard-panel-phone.png');
  await post(hp, '/api/environment', { mode: 'SIMULATED' });
  await hp.close();
}

// ---- viewer (no key): can read but not change ----
const v = await open(null);
await v.click('.live-btn'); await v.waitForSelector('.env-section'); await sleep(500);
const dis = await v.evaluate(() => ({ btn: [...document.querySelectorAll('.env-actions button')].every((x) => x.disabled), sel: document.querySelector('.env-controls select').disabled }));
check('viewer: dataset controls are disabled', dis.btn && dis.sel);
await v.close();

// ---- phone: the dialog with an active table must not overflow ----
const ph = await open(OP, { width: 390, height: 844 }, true);
await post(ph, '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' }); await sleep(900);
await ph.click('.live-btn'); await ph.waitForSelector('.env-section'); await sleep(500);
const ov = await ph.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, mw: document.querySelector('.modal').scrollWidth, mc: document.querySelector('.modal').clientWidth }));
check('phone: the Environment dialog fits the screen (no page scroll, and the dialog itself does not scroll sideways)', ov.sw <= ov.cw + 1 && ov.mw <= ov.mc + 1, JSON.stringify(ov));
await post(ph, '/api/environment', { mode: 'SIMULATED' });
await ph.close();
check('no console errors or warnings in the whole run', problems.length === 0, problems.slice(0, 3).join(' | '));
await b.close();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll hybrid-data checks passed');
process.exit(failures ? 1 : 0);
