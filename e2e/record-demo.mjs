// Records a scripted walk-through of the real app (real server, real browser, real clicks) as a backup demo video.
// Usage: node e2e/record-demo.mjs   (needs `npm run build`; starts its own throw-away server)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OP = 'operator-token-123456', ADMIN = 'admin-token-1234567';
const port = 4600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${port}`;
const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_ONBOARDING_BYPASS: 'true', ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '100000',
  ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-demo-')), ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, ARRAKIS_LEDGER_SECRET: 'demo-secret-0123456789abcdef' };
const server = spawn('node_modules/.bin/tsx', ['server/index.ts'], { env, stdio: 'ignore' });
const out = path.resolve('e2e/out/demo'); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
let browser;
try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* retry */ } await sleep(250); }
  browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, recordVideo: { dir: out, size: { width: 1600, height: 900 } } });
  const p = await ctx.newPage();
  const state = () => p.evaluate(async () => (await fetch('/api/state')).json());
  const until = async (fn, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await sleep(300); } return false; };
  const caption = (t) => p.evaluate((t) => {
    let el = document.getElementById('demo-cap');
    if (!el) { el = document.createElement('div'); el.id = 'demo-cap'; el.style.cssText = 'position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:99999;background:rgba(10,8,6,.92);color:#f1e3c4;border:1px solid #e8a23a;border-radius:10px;padding:12px 22px;font:600 20px Inter,system-ui,sans-serif;letter-spacing:.2px;max-width:1300px;text-align:center;pointer-events:none'; document.body.appendChild(el); }
    el.textContent = t; }, t);
  const click = async (text) => { const h = await p.evaluateHandle((t) => [...document.querySelectorAll('button')].find((x) => x.textContent.trim().toLowerCase().includes(t.toLowerCase()) && !x.disabled) ?? null, text);
    const el = h.asElement(); if (!el) throw new Error('no button ' + text); await el.scrollIntoViewIfNeeded(); await el.click(); await sleep(500); };
  const go = async (m) => { await p.evaluate((x) => (location.hash = '/' + x), m); await sleep(900); };
  await p.goto(`${BASE}/?intro=0#access=${ADMIN}`, { waitUntil: 'domcontentloaded' });
  await p.waitForSelector('.top-clock'); await sleep(1500);
  await caption('ARRAKIS PULSE: five engines, one shared simulation state'); await sleep(4500);
  await click('start'); await click('4×');
  await caption('Live server clock running at 4×. Every number comes from the server, not the browser'); await sleep(4500);
  await go('sandworm');
  await caption('Scenario: worm incursion'); await click('Stage incursion');
  await sleep(1500);
  await caption('Sandworm engine predicts the threat and locks the zone'); 
  await until(async () => (await state()).hazard.locks.length > 0, 90000); await sleep(2500);
  await go('overview');
  await caption('One lock reaches Spice, Water, Fleet and the ledger: alerts, throttled output, diverted haulers');
  await sleep(7000);
  await go('spice'); await caption('Spice engine: crawler allocation and a 12-cycle yield forecast'); await sleep(5000);
  await go('pathfinding'); await caption('Pathfinding: risk-weighted A* replans around the live worm-risk field'); await sleep(5500);
  await go('water'); await caption('Water engine: reserve, allocation modes and emergency throttling'); await sleep(5000);
  await go('security'); await caption('Security: every event is sealed in a signed, hash-chained ledger'); await sleep(4500);
  await caption('Red team: tamper with a stored block'); await click('Tamper with a stored block');
  await until(async () => { const s = await state(); return s.security?.integrity < 90 || s.fleet?.suspendedBySecurity; }, 30000);
  await sleep(1500);
  await caption('Tamper detected: integrity drops, fleet dispatch freezes, revenue is held in escrow'); await sleep(7000);
  await click('Restore from verified snapshot');
  await caption('Restore from the verified snapshot: the chain recovers and dispatch resumes'); await sleep(7000);
  await go('overview'); await caption('Five engines. One planet. Every decision benefits from all five.'); await sleep(4500);
  await ctx.close();
} finally { await browser?.close(); server.kill(); }
const vid = fs.readdirSync(out).find((f) => f.endsWith('.webm'));
console.log('recorded', vid);
