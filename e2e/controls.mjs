// Real-browser end-to-end check (optional; needs a Chrome/Chromium). Run through `npm run e2e`.
import puppeteer from 'puppeteer-core';
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4100';
const OP = process.env.E2E_OPERATOR_TOKEN ?? 'operator-token-123456';
async function launchBrowser() {
  let executablePath = process.env.CHROME_PATH;
  let extra = ['--no-sandbox'];
  if (!executablePath) {
    const { default: chromium } = await import('@sparticuz/chromium');
    executablePath = await chromium.executablePath();
    extra = chromium.args.filter((a) => a !== '--single-process' && a !== '--no-zygote');
  }
  return puppeteer.launch({ args: [...extra, '--disable-dev-shm-usage', '--hide-scrollbars'], executablePath, headless: process.env.CHROME_HEADLESS ?? 'shell' });
}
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
  await p.goto(`${BASE}/?intro=0${token ? '#access=' + token : ''}`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('.stage', { timeout: 15000 });
  return p;
}
const state = (p) => p.evaluate(async () => (await fetch('/api/state')).json());
const btn = async (p, text, { nth = 0 } = {}) => {
  const hs = await p.evaluateHandle((t) => [...document.querySelectorAll('button')].filter((x) => x.textContent.trim().toLowerCase().includes(t.toLowerCase())), text);
  const props = await hs.getProperties(); const el = [...props.values()][nth]?.asElement();
  if (!el) throw new Error('no button: ' + text); return el;
};
const go = async (p, m) => { await p.evaluate((x) => (location.hash = '/' + x), m); await sleep(500); };

// ---------- viewer (no token) ----------
const v = await page(null);
check('viewer sees live state without a key', (await v.$eval('.top-clock', (e) => e.textContent)).includes('SOL'));
check('viewer banner explains read-only', (await v.$eval('.banner', (e) => e.textContent)).includes('Read-only'));
const startDisabled = await v.evaluate(() => [...document.querySelectorAll('.top-controls button')].find((b) => /start|resume/i.test(b.textContent)).disabled);
check('viewer: Start is disabled (not a dead control)', startDisabled === true);
await go(v, 'security');
check('viewer: red-team controls disabled', await v.evaluate(() => [...document.querySelectorAll('button')].filter((b) => /tamper with|inject siphon|restore from/i.test(b.textContent)).every((b) => b.disabled)));
const denied = await v.evaluate(async () => (await fetch('/api/sim/start', { method: 'POST' })).status);
check('viewer: server rejects the mutation with 401', denied === 401);
await v.close();

// ---------- operator ----------
const p = await page(OP);
check('operator role recognised', (await p.$eval('.access-btn', (e) => e.textContent)).toLowerCase().includes('operator'));
check('access token stripped from URL', !(await p.evaluate(() => location.href)).includes('access='));

await (await btn(p, 'start')).click(); await sleep(1500);
let s = await state(p); check('Start runs the simulation', s.running === true && s.clock.tick > 0, `tick=${s.clock.tick}`);
await (await btn(p, '4×')).click(); await sleep(800);
s = await state(p); check('Speed 4× applied on server', s.speedMultiplier === 4 && s.clock.tickIntervalMs === 125);
const t1 = s.clock.tick; await sleep(1500); s = await state(p);
check('4× really ticks faster (≥8 ticks in 1.5 s)', s.clock.tick - t1 >= 8, `Δ=${s.clock.tick - t1}`);
await (await btn(p, 'pause')).click(); await sleep(500);
s = await state(p); const tp = s.clock.tick; await sleep(1000); const s2 = await state(p);
check('Pause freezes the clock', s.running === false && s2.clock.tick === tp);
await (await btn(p, 'step')).click(); await sleep(400);
check('Step advances exactly one tick', (await state(p)).clock.tick === tp + 1);

// scenario dialog -> worm incursion
await (await btn(p, 'scenario')).click(); await sleep(300);
await (await btn(p, 'Worm Incursion')).click();
await (await btn(p, 'Apply scenario')).click(); await sleep(600);
s = await state(p); check('Scenario dialog applies worm_incursion', s.scenario === 'worm_incursion');
await (await btn(p, 'resume')).click();
let locked = false;
for (let i = 0; i < 60 && !locked; i++) { await sleep(500); locked = (await state(p)).zones.some((z) => z.status === 'HAZARD_LOCK'); }
check('incursion drives a real HAZARD_LOCK', locked);
await go(p, 'overview'); await sleep(800);
check('overview alerts list shows the lock', (await p.$eval('.ov-side', (e) => e.textContent)).includes('HAZARD_LOCK'));
const crit = await p.$eval('.bell', (e) => e.className); check('alert bell flags critical', crit.includes('crit'));
await p.screenshot({ path: 'e2e/out/incursion-overview.png' });
await go(p, 'sandworm'); await sleep(600); await p.screenshot({ path: 'e2e/out/incursion-sandworm.png' });
await go(p, 'spice'); await sleep(600);
check('spice shows HAZARD LOCK badge + lock limiter', (await p.$eval('.zone-grid', (e) => e.textContent)).includes('HAZARD LOCK'));

// alerts drawer + ack (pause first: a running incursion keeps raising fresh alerts)
await (await btn(p, 'pause')).click(); await sleep(400);
await (await p.$('.bell')).click(); await sleep(400);
await (await btn(p, 'Acknowledge all')).click(); await sleep(600);
s = await state(p); check('Ack all clears unacknowledged alerts', s.alerts.every((a) => a.acknowledged) && s.metrics.unacknowledgedCritical === 0);
await p.keyboard.press('Escape'); await sleep(200);

// water override
await go(p, 'water');
await (await btn(p, 'Emergency')).click(); await sleep(600);
s = await state(p); check('Water Emergency override throttles cooling', s.water.allocation.mode === 'EMERGENCY' && s.water.allocation.throttle < 0.5, `throttle=${s.water.allocation.throttle}`);
await (await btn(p, 'Auto')).click(); await sleep(500);
check('Water Auto releases override', (await state(p)).water.allocation.override === null);


console.log('\nBROWSER PROBLEMS:', JSON.stringify(problems));
const unexpected = problems.filter((x) => !x.includes('401')); const expected401 = problems.length - unexpected.length;
check('no unexpected console errors/warnings', unexpected.length === 0, JSON.stringify(unexpected));
check('only the deliberate 401 probe(s) were logged', expected401 === 1, `n=${expected401}`);
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
