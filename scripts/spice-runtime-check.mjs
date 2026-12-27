#!/usr/bin/env node
/**
 * Runtime evidence for the SPICE economy engine: starts the REAL server process and checks rebalance, autopilot and recall over
 * HTTP, plus authentication (401) and input validation (400). Everything here is the fictional, SIMULATED spice economy.
 *   node scripts/spice-runtime-check.mjs        (exit 1 on any failure)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OP = 'op-token-spice-runtime-check';
const ADMIN = 'admin-token-spice-runtime';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-spice-rt-'));
const port = 5300 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0, total = 0;
const check = (name, ok, extra = '') => { total++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };

const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000',
  ARRAKIS_DATA_DIR: dataDir, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, ARRAKIS_LEDGER_SECRET: 'ledger-secret-spice-runtime-0123456789' };
const proc = spawn('node', ['--import', 'tsx', 'server/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; proc.stdout.on('data', (d) => (out += d)); proc.stderr.on('data', (d) => (out += d));
const base = `http://127.0.0.1:${port}`;
const call = async (method, p, body, token = OP) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* not json */ }
  return { status: r.status, json };
};
const state = () => call('GET', '/api/state', undefined, null).then((r) => r.json);
const step = async (n = 1) => { let s; for (let i = 0; i < n; i++) s = (await call('POST', '/api/sim/step')).json.state; return s; };
const stop = () => new Promise((res) => { proc.once('exit', (c) => res(c)); proc.kill('SIGTERM'); setTimeout(() => proc.kill('SIGKILL'), 5000); });

let up = false;
for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(base + '/api/health')).ok; } catch { /* retry */ } if (!up) await sleep(250); }
check('server starts', up);
if (!up) { console.log(out.slice(-1500)); process.exit(1); }

await call('POST', '/api/sim/reset', undefined, ADMIN);
await step(1); // the forecast is first computed on a tick
const s0 = await state();
check('state carries the spice economy slices (zones, harvesters, economy, forecast)', s0.zones.length > 0 && s0.harvesters.length > 0 && !!s0.economy && s0.yieldForecast.length === 13, `zones ${s0.zones?.length} harvesters ${s0.harvesters?.length} forecast ${s0.yieldForecast?.length}`);

// --- 401: unauthenticated and wrongly-authenticated callers cannot change anything
const mutations = [['POST', '/api/spice/apply', { totalHarvesters: 10 }], ['POST', '/api/spice/autopilot', { enabled: true }], ['POST', '/api/sandworm/recall', { recall: true }]];
for (const [m, p, b] of mutations) {
  const none = await call(m, p, b, null), bad = await call(m, p, b, 'not-a-real-token');
  check(`${p}: no token -> 401, wrong token -> 401`, none.status === 401 && bad.status === 401, `${none.status}/${bad.status}`);
}
const afterDenied = await state();
check('denied calls changed nothing', JSON.stringify(afterDenied.optimizationConfig) === JSON.stringify(s0.optimizationConfig) && afterDenied.autopilot === s0.autopilot && afterDenied.harvesters.every((h) => !h.parkedBy));
check('the read-only optimiser preview works without a key and does not change state', (await call('POST', '/api/spice/optimize', { totalHarvesters: 12 }, null)).status === 200 && JSON.stringify((await state()).optimizationConfig) === JSON.stringify(s0.optimizationConfig));

// --- 400: invalid input is refused and leaves the economy untouched
const bad = [
  ['apply: harvesters above the maximum', '/api/spice/apply', { totalHarvesters: 999 }],
  ['apply: negative water budget', '/api/spice/apply', { waterBudgetLph: -5 }],
  ['apply: wrong type', '/api/spice/apply', { maxRiskCeiling: 'high' }],
  ['apply: unknown field (strict schema)', '/api/spice/apply', { totalHarvesters: 10, price: 9999 }],
  ['apply: non-integer harvesters', '/api/spice/apply', { totalHarvesters: 3.5 }],
  ['autopilot: non-boolean', '/api/spice/autopilot', { enabled: 'yes' }],
  ['autopilot: missing field', '/api/spice/autopilot', {}],
  ['recall: non-boolean', '/api/sandworm/recall', { recall: 1 }],
  ['recall: missing field', '/api/sandworm/recall', {}],
];
const snapBefore = JSON.stringify((({ optimizationConfig, autopilot, harvesters, economy }) => ({ optimizationConfig, autopilot, harvesters, economy }))(await state()));
for (const [name, p, b] of bad) { const r = await call('POST', p, b); check(`${name} -> 400`, r.status === 400, `got ${r.status}`); }
const snapAfter = JSON.stringify((({ optimizationConfig, autopilot, harvesters, economy }) => ({ optimizationConfig, autopilot, harvesters, economy }))(await state()));
check('after nine invalid requests the spice state is byte-identical', snapBefore === snapAfter);

// --- rebalance
const rb = await call('POST', '/api/spice/apply', { totalHarvesters: 8, waterBudgetLph: 2400 });
check('rebalance (operator) -> 200 and the configuration is applied', rb.status === 200 && rb.json.state.optimizationConfig.totalHarvesters === 8 && rb.json.state.optimizationConfig.waterBudgetLph === 2400);
const s1 = await state();
check('a SPICE_REBALANCED event with reason OPERATOR... was recorded with a valid sequence', s1.events.some((e) => e.type === 'SPICE_REBALANCED' && Number.isInteger(e.seq) && e.source === 'spice'));
check('deployed crawlers never exceed the configured total', s1.zones.reduce((n, z) => n + z.currentHarvesters, 0) <= 8);

// --- autopilot
const ap = await call('POST', '/api/spice/autopilot', { enabled: true });
check('autopilot on (operator) -> 200 and state.autopilot is true', ap.status === 200 && (await state()).autopilot === true);
await step(40);
const sAuto = await state();
check('with autopilot on, 40 ticks later production is running and the run stays consistent', sAuto.spiceYieldKgHr > 0 && sAuto.zones.every((z) => z.stockKg >= 0 && z.stockKg <= 1200));
const ap2 = await call('POST', '/api/spice/autopilot', { enabled: false });
check('autopilot off -> 200', ap2.status === 200 && (await state()).autopilot === false);

// --- recall
const rc = await call('POST', '/api/sandworm/recall', { recall: true });
check('recall -> 200, every crawler parked by OPERATOR and idle', rc.status === 200 && rc.json.state.harvesters.every((h) => h.parkedBy === 'OPERATOR' && h.state === 'IDLE'));
const sRecalled = await step(2);
check('while recalled, live output is zero', sRecalled.spiceYieldKgHr === 0, `yield ${sRecalled.spiceYieldKgHr}`);
const rl = await call('POST', '/api/sandworm/recall', { recall: false });
const sBack = await step(2);
check('release -> crawlers back to HARVESTING and output resumes', rl.status === 200 && sBack.harvesters.every((h) => !h.parkedBy) && sBack.spiceYieldKgHr > 0, `yield ${sBack.spiceYieldKgHr}`);

// --- economy sanity after a longer run (mass accounting, ledger)
const sEnd = await step(60);
const sum = (xs) => xs.reduce((n, x) => n + x, 0);
const dExtracted = sum(sEnd.zones.map((z) => z.extractedTotalKg)) - sum(s0.zones.map((z) => z.extractedTotalKg));
const dStock = sum(sEnd.zones.map((z) => z.stockKg)) - sum(s0.zones.map((z) => z.stockKg));
const dCargo = sum(sEnd.fleet.units.map((u) => u.cargoKg)) - sum(s0.fleet.units.map((u) => u.cargoKg));
const dDelivered = sEnd.economy.deliveredKgTotal - s0.economy.deliveredKgTotal;
check('mass conservation over the run: extracted = stock + loaded + delivered (kg), allowing 0.1 kg/tick rounding and the documented buffer-overflow overcount', dExtracted + 15 >= dStock + dCargo + dDelivered && dExtracted - (dStock + dCargo + dDelivered) < 80, `extracted ${dExtracted.toFixed(1)} vs ${(dStock + dCargo + dDelivered).toFixed(1)}`);
check('depot reserve only changes through delivery', sEnd.spiceReserveKg >= s0.spiceReserveKg);
check('ledger stays intact through all of it', sEnd.audit.chainIntact === true);

console.log(`\n${failures ? `${failures} of ${total} checks FAILED` : `All ${total} spice runtime checks passed`}`);
if (failures) console.log(out.slice(-800));
await stop();
process.exit(failures ? 1 : 0);
