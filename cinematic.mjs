// Opening sequence, scene dock, scene transitions (pixel-level "never white" check) and effect levels.
import { BASE, decode, frameStats, getState, launchBrowser, openPage, post, sleep, stepToHour } from './lib.mjs';
import fs from 'node:fs';

let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} ${extra}`); if (!ok) failures++; };
fs.mkdirSync('e2e/out', { recursive: true });
const b = await launchBrowser();
const problems = [];
const p = await openPage(b, { query: '?fx=full', viewport: { width: 960, height: 540 }, problems });

// ---- opening sequence against the live server -------------------------------------------------
check('intro is shown on a fresh session', !!(await p.$('.intro')));
await sleep(4800);
const boot = await p.$eval('.boot', (e) => e.textContent);
const lines = await p.$$eval('.boot li', (l) => l.length);
check('boot checklist fully revealed (9 lines)', lines === 9, `lines=${lines}`);
const st = await getState(p);
check('checklist reports the real ledger state', boot.includes(`${st.audit.totalTransactions} blocks, chain intact`));
check('checklist reports all five engines from the server', ['Spice economy', 'Sandworm threat', 'Water intelligence', 'Ledger security', 'Route command'].every((n) => boot.includes(n)));
check('checklist reports the real clock', boot.includes(`Sol ${st.sol}`));
await p.screenshot({ path: 'e2e/out/intro.png' });
const enabled = await p.$eval('.intro-go', (e) => !e.disabled);
check('Enter is enabled once the uplink is live', enabled);
await p.keyboard.press('Enter');
await sleep(1300);
check('Enter dismisses the intro', !(await p.$('.intro')));
check('intro does not return in the same session', await p.evaluate(() => sessionStorage.getItem('arrakis.intro') === '1'));
await p.reload({ waitUntil: 'domcontentloaded' });
await p.waitForSelector('.top-clock', { timeout: 15000 });
check('a reload in the same tab skips the intro', !(await p.$('.intro')));

// ---- scene dock --------------------------------------------------------------------------------
const clickDock = async (text) => { const h = await p.evaluateHandle((t) => [...document.querySelectorAll('.scene-dock button')].find((x) => x.textContent.trim().toLowerCase().startsWith(t)), text); await h.asElement().click(); await sleep(150); };
const on = () => p.$$eval('.env-layer.on', (e) => e.map((x) => ['galaxy', 'desert', 'mountain'].find((c) => x.classList.contains(c))));
await post(p, '/api/sim/pause');
await stepToHour(p, 12);
for (const sc of ['desert', 'mountain', 'galaxy']) {
  await clickDock(sc);
  await sleep(1500);
  const layers = await on();
  check(`dock selects the ${sc} scene (exactly one visible layer)`, layers.length === 1 && layers[0] === sc, JSON.stringify(layers));
  check(`  ${sc}: panel opacity profile applied`, (await p.$eval('.app', (e) => e.getAttribute('data-scene'))) === sc);
}
await clickDock('auto');
await sleep(300);
check('Auto returns control to the module', (await p.evaluate(() => localStorage.getItem('arrakis.scene'))) === null);
await p.keyboard.press('d'); await sleep(200);
check('hotkey D selects the desert', (await on())[0] === 'desert');
await p.keyboard.press('3'); await sleep(300);
check('hotkey 3 opens Sandworm Watch', (await p.evaluate(() => location.hash)) === '#/sandworm');
await p.keyboard.press('a'); await sleep(1500);
check('Auto + Sandworm module => mountain scene', (await on())[0] === 'mountain');

// ---- transition frames: never white -----------------------------------------------------------
await clickDock('galaxy'); await sleep(1800);
const frames = [];
const t0 = Date.now();
await clickDock('desert');
for (let i = 0; i < 6; i++) {
  const buf = await p.screenshot({ type: 'png' });
  frames.push({ t: Date.now() - t0, ...frameStats(decode(buf)) });
  await sleep(120);
}
await sleep(1400);
const final = frameStats(decode(await p.screenshot({ type: 'png' })));
frames.push({ t: Date.now() - t0, ...final });
console.log('RESULT ' + JSON.stringify({ kind: 'transition', from: 'galaxy', to: 'desert', frames: frames.map((f) => ({ t: f.t, mean: +f.mean.toFixed(1), white: +f.whiteShare.toFixed(4) })) }));
check('no transition frame is white-ish (≤1% near-white pixels in every frame)', frames.every((f) => f.whiteShare <= 0.01), `max white share ${Math.max(...frames.map((f) => f.whiteShare)).toFixed(4)}`);
check('no transition frame is bright (mean luminance < 190)', frames.every((f) => f.mean < 190), `max mean ${Math.max(...frames.map((f) => f.mean)).toFixed(1)}`);
const minMean = Math.min(...frames.map((f) => f.mean));
check('the dark veil dip is visible during the change (darker than the settled scene)', minMean < final.mean * 0.92 || minMean < 25, `min ${minMean.toFixed(1)} vs settled ${final.mean.toFixed(1)}`);
check('transition classes clean up (no veil/streaks after settling)', (await p.$$eval('.warp-streaks', (e) => e.length)) === 0);

// ---- effect levels ------------------------------------------------------------------------------
await clickDock('desert'); await sleep(200);
const canv = () => p.$$eval('.env canvas', (c) => c.length);
const fullCanvases = await canv();
await clickDock('lite'); await sleep(300);
const liteCanvases = await canv();
await clickDock('off'); await sleep(300);
const offCls = await p.$eval('.env', (e) => e.className);
check('Full runs particle canvases; Lite/Off remove them', fullCanvases >= 1 && liteCanvases === 0, `full=${fullCanvases} lite=${liteCanvases}`);
check('Off applies the flat-backdrop class', offCls.includes('fx-off'));
check('effect level persists across reloads', await (async () => { await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('.top-clock'); return (await p.$eval('.env', (e) => e.className)).includes('fx-off'); })());
await p.evaluate(() => { localStorage.removeItem('arrakis.fx'); localStorage.removeItem('arrakis.scene'); });

const unexpected = problems.filter((x) => !x.includes('401'));
check('no console errors or warnings during the suite', unexpected.length === 0, JSON.stringify(unexpected));
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
