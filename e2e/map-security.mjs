// Real-browser end-to-end check (optional; needs a Chrome/Chromium). Run through `npm run e2e`.
import puppeteer from 'puppeteer-core';
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4100';
const OP = process.env.E2E_OPERATOR_TOKEN ?? 'operator-token-123456';
const ADMIN = process.env.E2E_ADMIN_TOKEN ?? 'admin-token-1234567';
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


let s;
const p = await page(OP);
await p.evaluate(async (t) => { await fetch('/api/sim/reset', { method: 'POST', headers: { authorization: 'Bearer ' + t } }); }, 'admin-token-1234567'); // isolate from earlier suites
await sleep(300);
check('operator role recognised', (await p.$eval('.access-btn', (e) => e.textContent)).toLowerCase().includes('operator'));
await (await btn(p, 'step')).click(); await sleep(300);
check('stepping while paused works (tick>0)', (await state(p)).clock.tick === 1);
// terrain painting
await go(p, 'pathfinding');
await (await btn(p, 'Edit terrain')).click(); await sleep(300);
const box = await (await p.$('.gridmap')).boundingBox();
const cell = (cx, cy) => [box.x + ((cx + 0.5) / 28) * box.width, box.y + ((cy + 0.5) / 18) * box.height];
const before = (await state(p)).terrain[10][20];
const [x0, y0] = cell(20, 10); const [x1, y1] = cell(22, 10);
await p.mouse.move(x0, y0); await p.mouse.down(); await p.mouse.move(x1, y1, { steps: 6 }); await p.mouse.up(); await sleep(800);
const after = (await state(p)).terrain;
check('Dragging on the map paints terrain on the server', after[10][20] === 'rock_outcrop' && after[10][21] === 'rock_outcrop', `before=${before}`);
await (await btn(p, 'Plan route')).click();
const [bx, by] = cell(24, 4);
await p.mouse.click(bx, by); await sleep(900);
check('Planner solves a route from one click on B (A = depot)', (await p.$eval('.grid-path', (e) => e.textContent)).includes('Risk reduced'));
await (await btn(p, 'Recalculate all routes')).click(); await sleep(400);
const rc = (await state(p)).transactions.filter((t) => t.category === 'OPERATOR_ACTION' && t.detail.includes('recalculate routes')).length; check('Recalculate routes is recorded as an operator action in the ledger', rc >= 1, `n=${rc}`);

// security audit + reset confirm
await go(p, 'security');
await (await btn(p, 'Verify entire ledger')).click(); await sleep(500);
check('Verify ledger works', (await state(p)).audit.chainIntact === true);
// Reset is admin-only (security phase): the operator's button is disabled; the confirm flow is exercised with an admin key.
check('Reset is disabled for an operator', await p.evaluate(() => [...document.querySelectorAll('button')].some((b) => /reset/i.test(b.textContent ?? '') && b.disabled && /admin/i.test(b.title))));
const pa = await page(ADMIN);
await go(pa, 'security');
check('admin role recognised', (await pa.$eval('.access-btn', (e) => e.textContent)).toLowerCase().includes('admin'));
await (await btn(pa, '↺ Reset')).click(); await sleep(300);
check('Reset requires confirmation (not yet reset)', (await state(pa)).clock.tick > 0);
await (await btn(pa, 'Confirm reset')).click(); await sleep(700);
s = await state(pa); check('Confirmed reset restores baseline, paused', s.clock.tick === 0 && s.running === false && s.scenario === 'nominal' && s.alerts.length === 0);

console.log('\nBROWSER PROBLEMS:', JSON.stringify(problems));
check('no console errors/warnings during the whole session', problems.length === 0);
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL E2E CHECKS PASSED');
process.exit(failures ? 1 : 0);

console.log('\nBROWSER PROBLEMS:', JSON.stringify(problems));
const unexpected = problems.filter((x) => !x.includes('401')); const expected401 = problems.length - unexpected.length;
check('no unexpected console errors/warnings', unexpected.length === 0, JSON.stringify(unexpected));
check('only the deliberate 401 probe(s) were logged', expected401 === 0, `n=${expected401}`);
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
