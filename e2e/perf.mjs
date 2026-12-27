// Cost of the scenery: frame intervals and main-thread time per scene x effects level (software-rendered headless Chromium).
import { launchBrowser, openPage, sleep, post } from './lib.mjs';

const [, , scene = 'desert', fx = 'full', running = 'paused', moduleName = 'overview'] = process.argv;
const b = await launchBrowser();
const problems = [];
const p = await openPage(b, { query: `?intro=0&fx=${fx}&scene=${scene}`, problems });
if (running === 'running') { await post(p, '/api/sim/speed', { speedMultiplier: 4 }); await post(p, '/api/sim/start'); } else await post(p, '/api/sim/pause');
await p.evaluate((m) => (location.hash = '/' + m), moduleName);
await sleep(1800);
await p.evaluate(() => { window.__d = []; let last = performance.now(); const f = (t) => { window.__d.push(t - last); last = t; window.__raf = requestAnimationFrame(f); }; window.__raf = requestAnimationFrame(f); });
const m0 = await p.metrics();
await sleep(4000);
const m1 = await p.metrics();
const d = await p.evaluate(() => { cancelAnimationFrame(window.__raf); return window.__d.slice(2); });
d.sort((a, c) => a - c);
const q = (f) => d[Math.min(d.length - 1, Math.floor(d.length * f))] ?? 0;
const canv = await p.$$eval('.env canvas', (c) => c.length);
const res = { kind: 'perf', module: moduleName, scene, fx, running, frames: d.length, medianMs: +q(0.5).toFixed(1), p95Ms: +q(0.95).toFixed(1), cpuPct: +(((m1.TaskDuration - m0.TaskDuration) / 4) * 100).toFixed(1), scriptPct: +(((m1.ScriptDuration - m0.ScriptDuration) / 4) * 100).toFixed(1), domNodes: m1.Nodes, heapMB: +(m1.JSHeapUsedSize / 1048576).toFixed(1), canvases: canv };
console.log('RESULT ' + JSON.stringify(res));
console.log(`${moduleName}/${scene}/${fx}/${running}: median ${res.medianMs} ms, p95 ${res.p95Ms} ms, CPU ${res.cpuPct}% (script ${res.scriptPct}%), ${res.domNodes} DOM nodes, ${res.heapMB} MB heap, ${canv} canvases`);
await b.close();
