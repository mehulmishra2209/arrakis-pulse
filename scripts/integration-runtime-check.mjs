#!/usr/bin/env node
/**
 * Five-engine runtime evidence over the REAL server process: one incident driven only through the HTTP API, observed in every engine's
 * slice of the public state, with the permission boundaries asserted on the way. SIMULATED world only (no dataset is loaded).
 *   node scripts/integration-runtime-check.mjs        (exit 1 on any failure)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OP = 'op-token-integration-runtime-check';
const ADMIN = 'admin-token-integration-runtime';
const SECRET = 'ledger-secret-integration-runtime-0123456789';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-int-rt-'));
const port = 5900 + Math.floor(Math.random() * 90);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0, total = 0;
const check = (name, ok, extra = '') => { total++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };
const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000',
  ARRAKIS_DATA_DIR: dataDir, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, ARRAKIS_LEDGER_SECRET: SECRET };
const proc = spawn('node', ['--import', 'tsx', 'server/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = ''; proc.stdout.on('data', (d) => (out += d)); proc.stderr.on('data', (d) => (out += d));
const base = `http://127.0.0.1:${port}`;
const call = async (method, p, body, token = OP) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* */ }
  return { status: r.status, json };
};
const state = () => call('GET', '/api/state', undefined, null).then((r) => r.json);
const step = async (n = 1) => { for (let i = 0; i < n; i++) { const r = await call('POST', '/api/sim/step'); if (r.status !== 200) throw new Error('step failed ' + r.status); } return state(); };
const stop = () => new Promise((res) => { proc.once('exit', (c) => res(c)); proc.kill('SIGTERM'); setTimeout(() => proc.kill('SIGKILL'), 5000); });

let up = false;
for (let i = 0; i < 80 && !up; i++) { try { up = (await fetch(base + '/api/health')).ok; } catch { /* retry */ } if (!up) await sleep(250); }
check('server starts', up);
if (!up) { console.log(out.slice(-1500)); process.exit(1); }

check('admin reset works (operator would get 403)', (await call('POST', '/api/sim/reset', undefined, OP)).status === 403 && (await call('POST', '/api/sim/reset', undefined, ADMIN)).status === 200);
let s = await step(30);
check('all five engines are live in the public state', s.zones.length > 0 && s.water.totalCapacityL > 0 && s.sandworm.worms.length > 0 && s.fleet.units.length > 0 && s.transactions.length > 8 && s.audit.chainIntact);
check('no dataset keys in the default (SIMULATED) state', !('environment' in s) && !('geo' in s));

// ---- incident: sandworm incursion -> hazard lock -> spice halts -> fleet reacts -> ledger records
check('operator starts a worm incursion', (await call('POST', '/api/sim/scenario', { scenario: 'worm_incursion' })).status === 200);
let locked = null;
for (let i = 0; i < 120 && !locked; i++) { s = await step(1); locked = s.zones.find((z) => z.status === 'HAZARD_LOCK') ?? null; }
check('SANDWORM -> SPICE: a zone is hazard-locked', !!locked, locked ? locked.id : '');
if (locked) {
  check('hazard engine and spice engine agree on the lock', s.hazard.locks.some((l) => l.zoneId === locked.id));
  check('crawlers in the locked zone are not harvesting', s.harvesters.filter((h) => h.zoneId === locked.id && h.state === 'HARVESTING').length === 0);
  check('PATHFINDING: no hauler is travelling to the locked zone', !s.fleet.units.some((u) => u.mission?.kind === 'SPICE_HAUL' && u.mission.phase === 'OUTBOUND' && u.mission.targetId === locked.id && u.state === 'ENROUTE'));
  check('SECURITY: lock and scenario change are in the signed ledger', s.transactions.some((t) => /HAZARD|SCENARIO|lock/i.test(t.category + t.detail)) && s.audit.chainIntact);
  check('WATER: allocation recalculated with a defined throttle', s.water.allocation.throttle >= 0 && s.water.allocation.throttle <= 1);
}
check('DASHBOARD: an alert is raised for the incident', s.alerts.length > 0);
s = await step(40);
check('state remains consistent after the incident (ledger intact, no negative stocks, reserve in range)',
  s.audit.chainIntact && s.zones.every((z) => z.stockKg >= 0) && s.water.totalReserveL >= 0 && s.water.totalReserveL <= s.water.totalCapacityL);

// ---- security incident and the permission boundary
const injectOp = await call('POST', '/api/security/inject', { kind: 'tamper' }, OP);
check('operator cannot inject a red-team fault (403)', injectOp.status === 403);
check('admin injects a tamper', (await call('POST', '/api/security/inject', { kind: 'tamper' }, ADMIN)).status === 200);
s = await step(3);
check('SECURITY -> SPICE/PATHFINDING: tamper detected, dispatch frozen, revenue held', !s.audit.chainIntact && s.fleet.suspendedBySecurity && s.economy.settlementHold);
check('operator cannot restore the ledger (403)', (await call('POST', '/api/security/inject', { kind: 'restore' }, OP)).status === 403);
check('admin restores it', (await call('POST', '/api/security/inject', { kind: 'restore' }, ADMIN)).status === 200);
s = await step(3);
check('RECOVERY: chain intact, freeze lifted, hold released', s.audit.chainIntact && !s.fleet.suspendedBySecurity && !s.economy.settlementHold);

// ---- viewer boundary
const viewerWrite = await call('POST', '/api/sim/pause', undefined, null);
check('an anonymous viewer can read the state but cannot control any engine (401)', viewerWrite.status === 401 && (await call('GET', '/api/state', undefined, null)).status === 200);
const rej = await call('GET', '/api/security/rejections', undefined, OP);
check('every refusal above is visible to operators in the rejection monitor', rej.status === 200 && rej.json.total >= 4, `total=${rej.json?.total}`);

// ---- scale of the evidence
s = await step(60);
check('after a longer mixed run every engine is still consistent', s.audit.chainIntact && s.ledgerTotal === s.audit.totalTransactions && s.transactions.length <= 60 && /* the public state windows the ledger to the newest 60 blocks */ s.bus.rejected === 0 && s.bus.loopGuardDrops === 0, `ticks=${s.clock.tick} ledger=${s.ledgerTotal} events=${s.bus.published}`);

console.log(`\n${failures ? `${failures} of ${total} checks FAILED` : `All ${total} integration runtime checks passed`}`);
if (failures) console.log(out.slice(-800));
await stop();
process.exit(failures ? 1 : 0);
