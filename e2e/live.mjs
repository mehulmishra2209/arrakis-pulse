// Real-browser test of the Live environment mode against a fake weather service (the real service is not reachable from CI).
import { BASE, OP, launchBrowser } from './lib.mjs';
const WX = process.env.E2E_WEATHER_BASE ?? 'http://127.0.0.1:4099';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failures++; };
const mode = (m) => fetch(`${WX}/__mode?m=${m}`);
const b = await launchBrowser();
const problems = [];
const p = await b.newPage();
p.on('console', (m) => { if (['error'].includes(m.type())) problems.push(m.text()); });
p.on('pageerror', (e) => problems.push(e.message));
await p.setViewport({ width: 1600, height: 1000 });
const api = (path, method = 'GET', body, tok = path === '/api/sim/reset' ? 'admin-token-1234567' : OP) => p.evaluate(async (path, method, body, tok) => { const r = await fetch(path, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: body ? JSON.stringify(body) : undefined }); return r.json(); }, path, method, body, tok);
const badge = () => p.$eval('.live-btn', (e) => e.textContent).catch(() => null);
const scenario = async () => (await api('/api/state')).scenario;
const clickText = async (t) => { const h = await p.evaluateHandle((t) => [...document.querySelectorAll('button')].find((x) => x.textContent.trim().includes(t) && !x.disabled) ?? null, t); const el = h.asElement(); if (!el) throw new Error('no button ' + t); await el.click(); await sleep(700); };
const until = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(250); } return false; };

await mode('calm');
await p.goto(`${BASE}/?intro=0&fx=lite#access=${OP}`, { waitUntil: 'domcontentloaded' });
await p.waitForSelector('.top-clock', { timeout: 20000 });
await api('/api/sim/reset', 'POST'); await sleep(600);
await until(async () => (await badge()) !== null);

check('badge starts as SIMULATED (live mode is off by default)', /SIMULATED/.test(await badge() ?? ''), await badge());
await clickText('Environment');
await p.waitForSelector('.live-grid');
check('dialog explains what is real and what is simulated', /stay simulated/.test(await p.$eval('.modal', (e) => e.textContent)));
await clickText('Use live weather');
await until(async () => /LIVE/.test(await badge() ?? ''));
check('calm real weather: badge LIVE with readings, scenario stays nominal', /LIVE · 31°C · 14 km\/h/.test(await badge() ?? '') && (await scenario()) === 'nominal', await badge());

await clickText('Switch to simulator');
check('switching back returns to SIMULATED', /SIMULATED/.test(await badge() ?? ''), await badge());
await mode('storm');
await clickText('Use live weather');
await until(async () => (await scenario()) === 'coriolis_storm');
const st = await api('/api/state');
check('storm-force real gusts put the simulation into a Coriolis storm (server state)', st.scenario === 'coriolis_storm' && st.scenarioConfig.stormIntensity > 0.15, `intensity=${st.scenarioConfig.stormIntensity}`);
await p.keyboard.press('Escape'); await sleep(500);
check('Scenario button shows the storm', /coriolis/i.test(await p.$eval('.scn-btn', (e) => e.textContent)));
check('badge shows the live reading', /LIVE · 29°C · 52 km\/h/.test(await badge() ?? ''), await badge());
const ledger = await api('/api/security/ledger?limit=200');
check('the scenario change was sealed in the ledger', JSON.stringify(ledger).includes('SCENARIO') || JSON.stringify(ledger).toLowerCase().includes('scenario'));

await clickText('Environment'); await p.waitForSelector('.live-grid');
await clickText('Switch to simulator');
check('switching off releases the storm it started', (await scenario()) === 'nominal');

await mode('heat');
await clickText('Use live weather');
await until(async () => (await scenario()) === 'drought');
const hs = await api('/api/state');
check('extreme dry heat puts the simulation into drought, with reduced vaporator efficiency', hs.scenario === 'drought' && hs.scenarioConfig.vaporatorEfficiency < 0.6, `eff=${hs.scenarioConfig.vaporatorEfficiency}`);
await clickText('Switch to simulator');

await api('/api/sim/scenario', 'POST', { scenario: 'worm_incursion' });
await mode('storm');
await clickText('Use live weather');
await sleep(800);
check('an operator-chosen scenario is never overridden', (await scenario()) === 'worm_incursion');
await clickText('Switch to simulator');
check('switching the feed off leaves the operator scenario alone', (await scenario()) === 'worm_incursion');
await api('/api/sim/scenario', 'POST', { scenario: 'nominal' });

await mode('fail');
await clickText('Use live weather');
await until(async () => /FALLBACK/.test(await badge() ?? ''));
check('weather service down: badge FALLBACK, simulator in control, app still works', /FALLBACK/.test(await badge() ?? '') && (await scenario()) === 'nominal' && (await api('/api/health')).ok === true, await badge());
await clickText('Switch to simulator');

const viewer = await b.newPage();
await viewer.goto(`${BASE}/?intro=0&fx=lite`, { waitUntil: 'domcontentloaded' });
await viewer.waitForSelector('.live-btn', { timeout: 20000 });
await viewer.click('.live-btn'); await sleep(500);
const disabled = await viewer.evaluate(() => { const x = [...document.querySelectorAll('button')].find((e) => /Use live weather/.test(e.textContent)); return x?.disabled; });
check('a read-only viewer can see the status but not switch it', disabled === true);
check('no console errors during the live-environment workflow', problems.length === 0, problems.slice(0, 3).join(' | '));
await b.close();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll live-environment checks passed');
process.exit(failures ? 1 : 0);
