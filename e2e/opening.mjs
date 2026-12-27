// Cinematic opening and MANDATORY operator onboarding, end to end: validation, no way around the name screen,
// refresh / back / corrupted-identity recovery, animation-off and reduced-motion flows, the test-only bypass, and a phone.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser, openPage, sleep, BASE } from './lib.mjs';

let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failures++; };
fs.mkdirSync('e2e/out', { recursive: true });
const b = await launchBrowser();
const problems = [];


const text = (p, sel) => p.$eval(sel, (e) => e.textContent);
const norm = async (p) => { await p.focus('#op-name'); await p.keyboard.down('Control'); await p.keyboard.press('KeyA'); await p.keyboard.up('Control'); await p.keyboard.press('Backspace'); };
async function finishOnboarding(p, name) {
  await p.waitForSelector('.intro');
  if (!(await p.$('#op-name'))) { await p.click('.intro-skip button'); await p.waitForSelector('#op-name'); await sleep(900); }
  await norm(p); await p.type('#op-name', name); await p.keyboard.press('Enter');
  await p.waitForSelector('.welcome-line', { timeout: 8000 }); await sleep(900);
  await p.keyboard.press('Enter'); await p.waitForSelector('.boot'); await sleep(4800);
  await p.click('.intro-go'); await sleep(1200);
}
const inApp = async (p) => !(await p.$('.intro')) && !!(await p.$('.top-clock'));

// ---- desktop, fresh visitor --------------------------------------------------------------------
let p = await openPage(b, { viewport: { width: 1600, height: 900 }, problems });
await sleep(3600);
await p.screenshot({ path: 'e2e/out/open-title.png' });
const box = await p.$eval('.mega-a', (e) => { const r = e.getBoundingClientRect(); return { w: r.width, vw: innerWidth, l: r.left, r: r.right }; });
check('the ARRAKIS title is enormous (at least 55% of the screen width) and fits on screen', box.w >= box.vw * 0.55 && box.l >= 0 && box.r <= box.vw, JSON.stringify(box));
await p.keyboard.press('Escape'); await p.waitForSelector('#op-name'); await sleep(1300);
check('Escape skips the scenes but cannot leave onboarding without a name', !!(await p.$('.intro')) && !!(await p.$('#op-name')));
await p.keyboard.press('Escape'); await sleep(900);
check('a second Escape still does not open the command centre', !!(await p.$('.intro')));
const labels = await p.$$eval('button, a', (els) => els.map((e) => e.textContent.toLowerCase()));
check('there is no "continue without a name" or guest path', !labels.some((l) => /without a name|guest|skip intro/.test(l)));
await p.screenshot({ path: 'e2e/out/open-identify.png' });
check('asks "Identify yourself, operator."', /identify yourself, operator/i.test(await text(p, '.id-title')));
await p.keyboard.press('Enter');
check('empty name is refused with a message', /enter a name/i.test(await text(p, '#op-err')) && !!(await p.$('#op-name')));
for (const [bad, re, label] of [['Agent7', /digits/i, 'digits'], ['1234', /digits/i, 'only digits'], ['Op_x', /letters, spaces, hyphens/i, 'underscore'], ['<img src=x>', /letters, spaces, hyphens/i, 'markup'], ['J. Atreides', /letters, spaces, hyphens/i, 'a full stop']]) {
  await norm(p); await p.type('#op-name', bad); await p.keyboard.press('Enter');
  check(`${label} refused with a clear inline message`, re.test(await text(p, '#op-err')) && !!(await p.$('#op-name')) && !(await p.$('.welcome-line')), JSON.stringify(await text(p, '#op-err')));
}
check('the invalid name was never stored', await p.evaluate(() => localStorage.getItem('arrakis.operator') === null));

// refresh in the middle of onboarding: still onboarding, nothing broken
await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro'); await sleep(600);
check('refresh mid-onboarding returns to onboarding (no dashboard, no dead end)', !!(await p.$('.intro')) && !!(await p.$('.intro-skip button, #op-name')));
await p.keyboard.press('Escape'); await p.waitForSelector('#op-name'); await sleep(900);
await norm(p); await p.type('#op-name', 'Mehul Mishra'); await p.keyboard.press('Enter');
await p.waitForSelector('.welcome-line', { timeout: 8000 }); await sleep(1500);
await p.screenshot({ path: 'e2e/out/open-welcome.png' });
check('welcome line uses the entered name', (await text(p, '.welcome-line')) === 'Welcome, Mehul Mishra.');
check('initialising line is shown', /initialising/i.test(await text(p, '.init-line')));
check('the validated name is persisted', await p.evaluate(() => localStorage.getItem('arrakis.operator') === 'Mehul Mishra'));
await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro'); await sleep(600);
check('refresh after the name is saved (but before finishing) does not lose the name', await p.evaluate(() => localStorage.getItem('arrakis.operator') === 'Mehul Mishra'));
await p.click('.intro-skip button'); await p.waitForSelector('.welcome-line'); await sleep(400);
check('and the welcome uses the stored name', /Mehul Mishra/.test(await text(p, '.welcome-line')));
await p.keyboard.press('Enter'); await p.waitForSelector('.boot'); await sleep(4800);
await p.screenshot({ path: 'e2e/out/open-boot.png' });
await p.click('.intro-go'); await sleep(1200);
check('the app opens after the sequence', await inApp(p));
check('operator name appears in the top bar', (await text(p, '.op-btn strong')) === 'Mehul Mishra');
await p.screenshot({ path: 'e2e/out/open-app.png' });

// refresh after onboarding: not restarted
await p.reload({ waitUntil: 'domcontentloaded' }); await sleep(1800);
check('refresh after onboarding does not restart it and keeps the identity', (await inApp(p)) && (await text(p, '.op-btn strong')) === 'Mehul Mishra');

// existing routes remain reachable (all six modules)
const routes = ['overview', 'spice', 'sandworm', 'water', 'security', 'pathfinding'];
let routeOk = true;
for (const r of routes) { await p.evaluate((x) => { location.hash = `#/${x}`; }, r); await sleep(500); if (!(await p.$('main#main')) || (await p.$('.intro'))) { routeOk = false; console.log('  route failed:', r); } }
check('after onboarding all six module routes render', routeOk);
// back navigation never exposes a broken state
await p.evaluate(() => history.back()); await sleep(500);
check('browser back keeps a consistent, accessible page', (await inApp(p)) && !!(await p.$('main#main')));
await p.close();

// ---- a later visit (new session, same browser profile) -------------------------------------------
p = await b.newPage(); p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(m.text()); });
await p.setViewport({ width: 1600, height: 900 });
await p.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await p.waitForSelector('.intro');
await p.evaluate(() => sessionStorage.clear());
await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro');
await p.click('.intro-skip button'); await p.waitForSelector('.welcome-line');
check('a returning operator is greeted by name without being asked again', (await text(p, '.welcome-line')) === 'Welcome back, Mehul Mishra.' && !(await p.$('#op-name')));
await p.click('.intro-actions .link'); // Not you? Change identity
await p.waitForSelector('#op-name');
check('identity can be changed and the old name is cleared', await p.evaluate(() => localStorage.getItem('arrakis.operator') === null));
await p.keyboard.press('Escape'); await sleep(900);
check('with no name, Escape does not open the command centre', !!(await p.$('.intro')));
await p.close();

// ---- corrupted / hand-edited stored identity -------------------------------------------------------
p = await b.newPage(); p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(m.text()); });
p.on('pageerror', (e) => problems.push(`[pageerror] ${e.message}`));
await p.setViewport({ width: 1280, height: 800 });
await p.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
await p.evaluate(() => { localStorage.setItem('arrakis.operator', '<img src=x onerror=alert(1)>'); sessionStorage.setItem('arrakis.intro', '1'); });
await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro'); await sleep(500);
check('corrupted stored identity (even with a session flag) returns to onboarding, no dashboard', !!(await p.$('.intro')));
await p.keyboard.press('Escape'); await p.waitForSelector('#op-name'); await sleep(900);
check('the name screen explains the stored identity was not valid', /not valid/i.test(await p.$eval('.id-notice', (e) => e.textContent).catch(() => '')));
check('the corrupt value was removed and nothing was rendered as markup', (await p.evaluate(() => localStorage.getItem('arrakis.operator'))) === null && !(await p.$('img[src="x"]')));
await p.evaluate(() => localStorage.setItem('arrakis.operator', '')); await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro');
check('an empty stored identity also returns to onboarding', !!(await p.$('.intro')));
await finishOnboarding(p, 'Recovered Operator');
check('onboarding completes normally after recovery', (await inApp(p)) && (await text(p, '.op-btn strong')) === 'Recovered Operator');
await p.close();

// ---- animations disabled (as if CSS animation failed) ---------------------------------------------
p = await b.newPage(); p.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(m.text()); });
await p.setViewport({ width: 1280, height: 800 });
await p.evaluateOnNewDocument(() => { localStorage.clear(); sessionStorage.clear(); const add = () => { const s = document.createElement('style'); s.textContent = '*,*::before,*::after{animation:none !important;transition:none !important}'; (document.head || document.documentElement).appendChild(s); }; document.addEventListener('DOMContentLoaded', add); if (document.readyState !== 'loading') add(); });
await p.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro');
await p.keyboard.press('Escape'); await p.waitForSelector('#op-name', { timeout: 6000 });
check('animations disabled: the name screen is reachable and usable', !!(await p.$('#op-name')));
await finishOnboarding(p, 'Static Operator');
check('animations disabled: onboarding completes and the app opens', await inApp(p));
await p.close();

// ---- reduced motion --------------------------------------------------------------------------------
p = await b.newPage(); await p.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
await p.setViewport({ width: 1280, height: 800 });
await p.evaluateOnNewDocument(() => { if (!sessionStorage.getItem('__seeded')) { localStorage.clear(); sessionStorage.clear(); sessionStorage.setItem('__seeded', '1'); } });
await p.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro');
await sleep(1500);
check('reduced motion: no timed scenes; the mission is shown and waits for the person', (await p.$eval('.intro', (e) => e.className)).includes('stage-mission') && (await p.$$('.pillars li')).length === 5);
const anim = await p.$$eval('.intro .scene-line, .intro .pillars li', (els) => els.map((e) => getComputedStyle(e).animationName));
check('reduced motion: scene animations are off', anim.every((n) => n === 'none'), JSON.stringify(anim));
await finishOnboarding(p, 'Calm Operator');
check('reduced motion: onboarding is functional end to end', (await inApp(p)) && (await text(p, '.op-btn strong')) === 'Calm Operator');
await p.close();

// ---- the bypass is test-only -------------------------------------------------------------------------
// This suite's own server was started with ARRAKIS_ONBOARDING_BYPASS=true (the test harness does that); a second server
// WITHOUT it must ignore ?intro=0, which is what a production deployment looks like.
const port2 = 5200 + Math.floor(Math.random() * 300);
const env2 = { ...process.env, NODE_ENV: 'production', PORT: String(port2), ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_RATE_LIMIT: '100000', ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-open2-')), ARRAKIS_OPERATOR_TOKEN: 'operator-token-123456', ARRAKIS_ADMIN_TOKEN: 'admin-token-1234567', ARRAKIS_LEDGER_SECRET: 'opening2-secret-0123456789ab' };
delete env2.ARRAKIS_ONBOARDING_BYPASS;
const srv2 = spawn('node_modules/.bin/tsx', ['server/index.ts'], { env: env2, stdio: 'ignore', detached: true });
const stop2 = () => { try { process.kill(-srv2.pid, 'SIGKILL'); } catch { /* gone */ } };
process.on('exit', stop2);
const BASE2 = `http://127.0.0.1:${port2}`;
let up = false; for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(`${BASE2}/api/health`)).ok; } catch { /* retry */ } if (!up) await sleep(250); }
check('(a second server without the bypass variable started)', up);
if (up) {
  p = await b.newPage(); await p.setViewport({ width: 1280, height: 800 });
  await p.goto(`${BASE2}/?intro=0`, { waitUntil: 'domcontentloaded' }); await sleep(1500);
  check('production-like server: ?intro=0 is ignored and onboarding still runs', !!(await p.$('.intro')));
  check('production-like server: the page carries no bypass marker', !(await p.$('meta[name="arrakis-onboarding-bypass"]')));
  await p.close();
  p = await b.newPage(); await p.setViewport({ width: 1280, height: 800 });
  await p.evaluateOnNewDocument(() => { try { localStorage.clear(); sessionStorage.clear(); } catch { /* ignore */ } });
  await p.goto(`${BASE}/?intro=0`, { waitUntil: 'domcontentloaded' }); await sleep(1800);
  check('test server (bypass env set): ?intro=0 opens the app and the top bar says "Test mode"', (await inApp(p)) && (await text(p, '.op-btn strong')) === 'Test mode');
  await p.close();
}
stop2();

// ---- phone ---------------------------------------------------------------------------------------
p = await b.newPage(); await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
await p.evaluateOnNewDocument(() => { if (!sessionStorage.getItem('__seeded')) { localStorage.clear(); sessionStorage.clear(); sessionStorage.setItem('__seeded', '1'); } });
await p.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' }); await p.waitForSelector('.intro');
await sleep(3600); await p.screenshot({ path: 'e2e/out/open-phone-title.png' });
const t = await p.$eval('.mega-a', (e) => { const r = e.getBoundingClientRect(); return { l: r.left, r: r.right, vw: innerWidth }; });
check('phone: the title fits the screen', t.l >= 0 && t.r <= t.vw + 1, JSON.stringify(t));
await p.click('.intro-skip button'); await p.waitForSelector('#op-name'); await sleep(1300);
await p.screenshot({ path: 'e2e/out/open-phone-identify.png' });
check('phone: no horizontal overflow on the identification screen', await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
await p.close();

check('no console errors or warnings during the suite', problems.length === 0, JSON.stringify(problems.slice(0, 3)));
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nAll opening checks passed');
process.exit(failures ? 1 : 0);
