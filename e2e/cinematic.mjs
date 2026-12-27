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
// The opening now has scenes, operator identification and a welcome before the live boot checklist: step through them.
await p.screenshot({ path: 'e2e/out/intro-awaken.png' });
await sleep(3400); await p.screenshot({ path: 'e2e/out/intro-title.png' });
await sleep(4500); await p.screenshot({ path: 'e2e/out/intro-mission.png' });
await p.click('.intro-skip button');
await p.waitForSelector('#op-name');
await sleep(1400);
await p.screenshot({ path: 'e2e/out/intro-identify.png' });
await p.type('#op-name', 'Mehul Mishra');
await p.keyboard.press('Enter');
await p.waitForSelector('.welcome-line');
await sleep(1800);
check('welcome line greets the operator', (await p.$eval('.welcome-line', (e) => e.textContent)) === 'Welcome, Mehul Mishra.');
await p.screenshot({ path: 'e2e/out/intro-welcome.png' });
check('operator name is persisted', await p.evaluate(() => localStorage.getItem('arrakis.operator') === 'Mehul Mishra'));
await p.keyboard.press('Enter');
await p.waitForSelector('.boot');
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
check('operator name is shown in the top bar', (await p.$eval('.op-btn strong', (e) => e.textContent)) === 'Mehul Mishra');

// ---- scene dock --------------------------------------------------------------------------------
const clickDock = async (text) => { /* below 1181 px the dock starts collapsed to one button (it would otherwise cover content): open it first */ const col = await p.$('.scene-dock.collapsed .dock-toggle'); if (col) { await col.click(); await sleep(150); } const h = await p.evaluateHandle((t) => [...document.querySelectorAll('.scene-dock button')].find((x) => x.textContent.trim().toLowerCase().startsWith(t)), text); await h.asElement().click(); await sleep(150); };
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

// ---- mountain cloud layers must be double-width so the drift never opens a gap at the right edge
await clickDock('mountain'); await sleep(300);
const cloudW = await p.evaluate(() => ({ env: document.querySelector('.env').getBoundingClientRect().width, clouds: [...document.querySelectorAll('.cloud-layer')].map((e) => e.getBoundingClientRect().width) }));
check('mountain cloud layers are double-width (no empty strip while drifting)', cloudW.clouds.length >= 3 && cloudW.clouds.every((w) => w >= cloudW.env * 1.9), JSON.stringify(cloudW));

// ---- scenery layers must cover the viewport at the extremes of parallax (±0.5 × k px) and drift (±14px)
for (const sc of ['desert', 'mountain']) {
  await clickDock(sc); await sleep(400);
  const gaps = await p.evaluate(() => {
    const vw = innerWidth, out = [];
    const root = document.querySelector('.env');
    for (const dir of [-1, 1]) {
      root.style.setProperty('--px', String(0.5 * dir));
      const drifts = [...document.querySelectorAll('.env .layer.drifting')];
      drifts.forEach((d) => { d.style.animation = 'none'; d.style.transform = `translateX(${14 * dir}px)`; });
      // parallax wrappers carry up to +/-16px; measure every scenery wrapper/layer in the visible scene
      for (const e of document.querySelectorAll('.env .env-layer.on .par, .env .env-layer.on .layer, .env .env-layer.on .cloud-layer')) {
        const r = e.getBoundingClientRect();
        if (r.width > 0 && (r.left > 0.5 || r.right < vw - 0.5)) out.push(`${e.className.baseVal ?? e.className} L${r.left.toFixed(0)} R${r.right.toFixed(0)} dir${dir}`);
      }
      drifts.forEach((d) => { d.style.animation = ''; d.style.transform = ''; });
    }
    root.style.removeProperty('--px');
    return out;
  });
  check(`${sc}: scenery layers cover the full width at the extremes of parallax and drift`, gaps.length === 0, JSON.stringify(gaps.slice(0, 3)));
}

// ---- effect levels ------------------------------------------------------------------------------
await clickDock('desert'); await sleep(200);
// Animated particle canvases in the visible layer only: the baked .nebula canvas is a static backdrop, and hidden layers keep inactive (loop-less) canvases mounted.
const canv = () => p.$$eval('.env .env-layer.on canvas:not(.nebula)', (c) => c.length);
const fullCanvases = await canv();
await clickDock('lite'); await sleep(300);
const liteCanvases = await canv();
await clickDock('off'); await sleep(300);
const offCls = await p.$eval('.env', (e) => e.className);
check('Full runs particle canvases; Lite/Off remove them', fullCanvases >= 1 && liteCanvases === 0, `full=${fullCanvases} lite=${liteCanvases}`);
check('Off applies the flat-backdrop class', offCls.includes('fx-off'));
check('effect level persists across reloads', await (async () => { await p.goto(`${BASE}/?intro=0`, { waitUntil: 'domcontentloaded' }); /* no ?fx override: the stored choice must win */ await p.waitForSelector('.top-clock'); return (await p.$eval('.env', (e) => e.className)).includes('fx-off'); })());
await p.evaluate(() => { localStorage.removeItem('arrakis.fx'); localStorage.removeItem('arrakis.scene'); });

const unexpected = problems.filter((x) => !x.includes('401'));
check('no console errors or warnings during the suite', unexpected.length === 0, JSON.stringify(unexpected));
await b.close();
console.log(failures ? `\n${failures} FAILED` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
