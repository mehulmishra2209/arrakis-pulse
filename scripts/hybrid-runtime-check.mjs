#!/usr/bin/env node
/**
 * Runtime evidence for the hybrid environment: starts the REAL server process and checks behaviour over HTTP/SSE.
 * Uses the labelled synthetic fixture (ARRAKIS_ALLOW_FIXTURES=true); real datasets need `npm run data:fetch`.
 *   node scripts/hybrid-runtime-check.mjs        (writes a log to stdout; exit 1 on any failure)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OP = 'op-token-hybrid-runtime-check';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-hyb-'));
let port = 4600 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0, total = 0;
const check = (name, ok, extra = '') => { total++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };
const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);

function launch(extra = {}) {
  port++;
  const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'true', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000',
    ARRAKIS_DATA_DIR: dataDir, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: 'admin-token-hybrid-runtime', ARRAKIS_LEDGER_SECRET: 'ledger-secret-hybrid-runtime-0123456789', ARRAKIS_ALLOW_FIXTURES: 'true', ...extra };
  const proc = spawn('node', ['--import', 'tsx', 'server/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; proc.stdout.on('data', (d) => (out += d)); proc.stderr.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body, token = OP) => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };
  const ready = async () => { for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/health')).ok) return true; } catch { /* retry */ } await sleep(250); } return false; };
  const stop = () => new Promise((res) => { proc.once('exit', (c) => res(c)); proc.kill('SIGTERM'); setTimeout(() => proc.kill('SIGKILL'), 5000); });
  return { proc, base, call, ready, stop, out: () => out };
}
const waterOf = (s) => ({ bd: s.water.breakdown, reserve: s.water.totalReserveL, net: s.water.netBalanceLph, forecast: s.water.forecast });
async function steps(srv, n) { let s; for (let i = 0; i < n; i++) s = (await srv.call('POST', '/api/sim/step')).json.state; return s; }

let srv = launch();
check('server starts with fixtures allowed', await srv.ready());
let r = await srv.call('GET', '/api/environment', undefined, null);
check('viewer can list datasets; the fixture is labelled as one', r.status === 200 && r.json.datasets.length === 2 && r.json.datasets.every((d) => d.kind === 'fixture' && /^SYNTHETIC TEST FIXTURE/.test(d.title)));
check('default mode is SIMULATED and the snapshot has no environment key', r.json.mode === 'SIMULATED' && !('environment' in (await srv.call('GET', '/api/state', undefined, null)).json));
check('switching without a key is refused (401)', (await srv.call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' }, null)).status === 401);
check('malformed and unknown requests are refused (400)', (await srv.call('POST', '/api/environment', { mode: 'REPLAY', bogus: 1 })).status === 400 && (await srv.call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'nope-nope' })).status === 400);

// 1) SIMULATED baseline over 40 steps
await srv.call('POST', '/api/sim/reset', undefined, 'admin-token-hybrid-runtime');
const simA = waterOf(await steps(srv, 40));
// 2) REPLAY from a hot dry afternoon, twice: must differ from SIMULATED and be identical to itself
const replay = async () => { await srv.call('POST', '/api/sim/reset', undefined, 'admin-token-hybrid-runtime'); await srv.call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-01T15:00:00Z' }); return waterOf(await steps(srv, 40)); };
const rep1 = await replay(); const rep2 = await replay();
check('REPLAY changes the water balance versus SIMULATED (same policy, same 40 ticks)', rep1.net !== simA.net && rep1.bd.evaporationLossLph !== simA.bd.evaporationLossLph, `net ${simA.net} -> ${rep1.net} L/h; evaporation ${simA.bd.evaporationLossLph} -> ${rep1.bd.evaporationLossLph} L/h`);
check('REPLAY is reproducible through the HTTP API (two runs, identical water state)', sha(rep1) === sha(rep2), sha(rep1));
check('REPLAY adds a rainfall term to the breakdown; SIMULATED has none', 'rainfallLph' in rep1.bd && !('rainfallLph' in simA.bd));

// 3) SSE carries the environment
const ac = new AbortController();
const sse = await fetch(srv.base + '/api/stream', { signal: ac.signal });
const reader = sse.body.getReader(); let buf = ''; const dec = new TextDecoder();
while (!/\n\n/.test(buf.split('event: snapshot')[1] ?? '')) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); }
ac.abort();
const snap = JSON.parse(buf.split('data: ')[1].split('\n\n')[0]);
check('the SSE snapshot includes the environment, its provenance fields and the fixture label', snap.environment?.mode === 'REPLAY' && snap.environment.fields.every((f) => ['OBSERVED', 'REANALYSIS', 'DERIVED', 'SIMULATED', 'PREDICTED'].includes(f.provenance)) && snap.environment.dataset.kind === 'fixture');
const s0 = (await srv.call('GET', '/api/state')).json;
check('ledger integrity stays intact while replaying (chain, anchor, signatures)', s0.audit.chainIntact && s0.audit.anchorOk && s0.audit.signatureFailures === 0, `blocks ${s0.audit.totalTransactions}, integrity ${s0.audit.integrityScorePct}%`);
const evs = s0.events.map((e) => e.type);
check('the bus recorded ENVIRONMENT_UPDATED events, consumed by the water engine', s0.events.some((e) => e.type === 'ENVIRONMENT_UPDATED' && e.consumedBy.includes('water')), `${evs.filter((t) => t === 'ENVIRONMENT_UPDATED').length} in window`);
check('no rejected payloads and no handler errors on the bus', s0.bus.rejected === 0 && s0.bus.loopGuardDrops === 0);
check('tamper in REPLAY is still detected (security engine unaffected)', (await srv.call('POST', '/api/security/inject', { kind: 'tamper' }, 'admin-token-hybrid-runtime')).status === 200 && (await srv.call('POST', '/api/security/audit')).json.state.audit.chainIntact === false);
await srv.call('POST', '/api/security/inject', { kind: 'restore' }, 'admin-token-hybrid-runtime');

// 4) Persistence across a real SIGTERM restart
await srv.call('POST', '/api/sim/reset', undefined, 'admin-token-hybrid-runtime');
await srv.call('POST', '/api/environment', { mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-02T06:00:00Z', perturbation: { tempOffsetC: 4 } });
const before = await steps(srv, 13);
await sleep(2200); // persistence is debounced
const code = await srv.stop();
check('SIGTERM shuts the server down cleanly (exit 0)', code === 0, `exit ${code}`);
srv = launch(); await srv.ready();
const after = (await srv.call('GET', '/api/state', undefined, null)).json;
check('restart restores the HYBRID run exactly (dataset, tick, what-if, dataset time)', after.environment?.mode === 'HYBRID' && after.clock.tick === before.clock.tick && after.environment.datasetTime === before.environment.datasetTime && after.environment.perturbation.tempOffsetC === 4, `${after.environment?.datasetTime}`);
const cont = await steps(srv, 5);
check('the restored run continues from the right place', cont.clock.tick === before.clock.tick + 5 && cont.environment.datasetTime > before.environment.datasetTime);
await sleep(2200); await srv.stop();
srv = launch({ ARRAKIS_ALLOW_FIXTURES: 'false' }); await srv.ready();
const lost = (await srv.call('GET', '/api/state', undefined, null)).json;
check('restart WITHOUT the dataset falls back to SIMULATED instead of replaying unverifiable data', lost.environment === undefined && lost.events.some((e) => e.type === 'ENVIRONMENT_UPDATED' && /dataset-unavailable/.test(e.summary)));
const env = (await srv.call('GET', '/api/environment', undefined, null)).json;
check('and the API reports no datasets', env.datasets.length === 0 && env.mode === 'SIMULATED');
await srv.stop();
console.log(failures ? `\n${failures} of ${total} checks FAILED` : `\nAll ${total} hybrid runtime checks passed`);
process.exit(failures ? 1 : 0);
