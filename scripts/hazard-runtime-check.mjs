#!/usr/bin/env node
/**
 * Runtime evidence for the HAZARD integration: starts the REAL server process and checks behaviour over HTTP/SSE.
 * Uses the labelled synthetic fixture (ARRAKIS_ALLOW_FIXTURES=true); real datasets need `npm run data:fetch`.
 *   node scripts/hazard-runtime-check.mjs        (writes a log to stdout; exit 1 on any failure)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OP = 'op-token-hazard-runtime-check';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-haz-'));
let port = 4900 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0, total = 0;
const check = (name, ok, extra = '') => { total++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };
const sha = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 16);

function launch(extra = {}) {
  port++;
  const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'true', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000',
    ARRAKIS_DATA_DIR: dataDir, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: 'admin-token-hazard-runtime', ARRAKIS_LEDGER_SECRET: 'ledger-secret-hazard-runtime-0123456789', ARRAKIS_ALLOW_FIXTURES: 'true', ...extra };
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

const hazOf = (s) => ({ worms: s.sandworm.worms, sensors: s.sandworm.sensors.map((x) => [x.id, x.rmsVibration, x.status]), threat: s.sandworm.threatIndex, atmosphere: s.hazard.atmosphere ?? null });
const GALE_START = '2000-06-02T04:00:00Z'; // dataset hour 28; the scripted gale blows in hours 30-35 (ticks 8-23)
const ADMIN = 'admin-token-hazard-runtime';
const gale = async (srv, mode = 'REPLAY', extra = {}) => { await srv.call('POST', '/api/sim/reset', undefined, ADMIN); const r = await srv.call('POST', '/api/environment', { mode, datasetId: 'synthetic-fixture-gale-3d', startTime: GALE_START, ...extra }); return r; };

let srv = launch();
check('server starts with fixtures allowed', await srv.ready());
// 1) SIMULATED baseline
await srv.call('POST', '/api/sim/reset', undefined, ADMIN);
const simSteps = []; for (let i = 0; i < 24; i++) simSteps.push(hazOf((await srv.call('POST', '/api/sim/step')).json.state));
const simState = (await srv.call('GET', '/api/state', undefined, null)).json;
check('SIMULATED: no environment key, no hazard.atmosphere, no INTERFERENCE without a scenario', !('environment' in simState) && !('atmosphere' in simState.hazard) && simSteps.every((h) => h.atmosphere === null && h.sensors.every((x) => x[2] !== 'INTERFERENCE')));

// 2) REPLAY through the gale
let r = await gale(srv);
check('REPLAY of the synthetic gale fixture starts (operator key)', r.status === 200 && r.json.state.environment.mode === 'REPLAY');
// The state keeps only the newest events, so collect them as they are produced (the environment switch happened at reset+POST, before step 1).
const seenEvents = new Map(r.json.state.events.map((e) => [e.seq, e]));
const repSteps = [];
for (let i = 0; i < 24; i++) { const stt = (await srv.call('POST', '/api/sim/step')).json.state; repSteps.push(hazOf(stt)); for (const e of stt.events) seenEvents.set(e.seq, e); }
const levels = repSteps.map((h) => h.atmosphere.level);
check('atmosphere starts NORMAL, reaches SEVERE in the gale, and the band changes are visible tick by tick', levels[0] === 'NORMAL' && levels.includes('SEVERE'), levels.filter((l, i) => i === 0 || l !== levels[i - 1]).join(' > '));
const galeTick = repSteps.find((h) => h.atmosphere.sensorInterference);
check('during the gale exactly sensors 0,3,6,... report INTERFERENCE (the storm-scenario pattern)', !!galeTick && galeTick.sensors.every((x, i) => (x[2] === 'INTERFERENCE') === (i % 3 === 0)));
check('sensors really hear the wind: RMS is higher than the SIMULATED twin at the same tick', repSteps[16].sensors.some((x, i) => x[1] > simSteps[16].sensors[i][1]), `rms sensor0 ${simSteps[16].sensors[0][1]} -> ${repSteps[16].sensors[0][1]}`);
check('worms are untouched by the weather: positions and agitation equal the SIMULATED twin at every one of 24 ticks', repSteps.every((h, i) => JSON.stringify(h.worms) === JSON.stringify(simSteps[i].worms)));
const st = (await srv.call('GET', '/api/state', undefined, null)).json;
const evAll = [...seenEvents.values()];
const atmEvents = evAll.filter((e) => e.type === 'HAZARD_ATMOSPHERE_CHANGED');
check('hazard events recorded: one HAZARD_ATMOSPHERE_CHANGED per band change (NORMAL>ELEVATED>HIGH>SEVERE = 3)', atmEvents.length === 3, atmEvents.map((e) => e.summary.split(' (')[0]).join(' | '));
check('ENVIRONMENT_UPDATED (mode-change) was consumed by BOTH the water and the hazard engine', evAll.some((e) => e.type === 'ENVIRONMENT_UPDATED' && e.consumedBy.includes('water') && e.consumedBy.includes('sandworm')));
check('ledger integrity stays intact (chain, anchor, signatures)', st.audit.chainIntact && st.audit.anchorOk && st.audit.signatureFailures === 0, `blocks ${st.audit.totalTransactions}, ${st.audit.integrityScorePct}%`);
check('no rejected payloads or loop-guard drops on the bus', st.bus.rejected === 0 && st.bus.loopGuardDrops === 0);

// 3) provenance in the live snapshot over SSE
const ac = new AbortController();
const sse = await fetch(srv.base + '/api/stream', { signal: ac.signal });
const reader = sse.body.getReader(); let buf = ''; const dec = new TextDecoder();
while (!/\n\n/.test(buf.split('event: snapshot')[1] ?? '')) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); }
ac.abort();
const snap = JSON.parse(buf.split('data: ')[1].split('\n\n')[0]);
const hp = Object.fromEntries(snap.environment.hazardProvenance.map((p) => [p.path, p.provenance]));
check('SSE snapshot: worms, threat, sensors and the risk timeline are SIMULATED; nothing in hazard claims REANALYSIS/OBSERVED/PREDICTED',
  hp['sandworm.worms'] === 'SIMULATED' && hp['sandworm.threatIndex'] === 'SIMULATED' && hp['sandworm.forecastTimeline'] === 'SIMULATED' && Object.values(hp).every((v) => ['SIMULATED', 'DERIVED'].includes(v)), JSON.stringify(hp['hazard.atmosphere']));
check('SSE snapshot: fixture data never carries OBSERVED, REANALYSIS or DERIVED', snap.environment.fields.every((f) => f.provenance === 'SIMULATED') && snap.environment.dataset.kind === 'fixture');

// 4) reproducibility through the HTTP API
const run2 = async () => { await gale(srv); const out = []; for (let i = 0; i < 24; i++) out.push(hazOf((await srv.call('POST', '/api/sim/step')).json.state)); return sha(out); };
const h1 = await run2(); const h2 = await run2();
check('REPLAY is reproducible: two full runs through the API give an identical hazard history', h1 === h2 && h1 === sha(repSteps), h1);

// 5) HYBRID wind what-if
r = await gale(srv, 'HYBRID', { startTime: '2000-06-01T12:00:00Z', perturbation: { windScale: 3 } });
const wi = (await srv.call('POST', '/api/sim/step')).json.state;
const gf = wi.environment.fields.find((f) => f.key === 'gustKmh');
check('HYBRID wind what-if (x3) on a calm afternoon: gust field SIMULATED with the original kept, interference raised', gf.provenance === 'SIMULATED' && gf.observedValue < gf.value && wi.hazard.atmosphere.sensorInterference === true, `gust ${gf.observedValue} -> ${gf.value} km/h`);
check('an out-of-range wind scale is clamped to 3; a wrong type is refused', (await srv.call('POST', '/api/environment', { mode: 'HYBRID', datasetId: 'synthetic-fixture-gale-3d', perturbation: { windScale: 99 } })).json.state.environment.perturbation.windScale === 3
  && (await srv.call('POST', '/api/environment', { mode: 'HYBRID', datasetId: 'synthetic-fixture-gale-3d', perturbation: { windScale: 'x' } })).status === 400);
check('viewers cannot change the environment (401) and the live-weather conflict still holds', (await srv.call('POST', '/api/environment', { mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d' }, null)).status === 401 && (await srv.call('POST', '/api/live', { enabled: true })).status === 409);

// 6) Back to SIMULATED
r = await srv.call('POST', '/api/environment', { mode: 'SIMULATED' });
check('Back to SIMULATED removes environment and atmosphere at once', r.status === 200 && !('environment' in r.json.state) && !('atmosphere' in r.json.state.hazard) && r.json.state.sandworm.sensors.every((x) => x.status !== 'INTERFERENCE'));
check('tamper is still detected afterwards (security engine unaffected)', (await srv.call('POST', '/api/security/inject', { kind: 'tamper' }, ADMIN)).status === 200 && (await srv.call('POST', '/api/security/audit')).json.state.audit.chainIntact === false);
await srv.call('POST', '/api/security/inject', { kind: 'restore' }, ADMIN);

// 7) real SIGTERM restart mid-gale, then a restart without the dataset
await gale(srv); for (let i = 0; i < 12; i++) await srv.call('POST', '/api/sim/step');
const before = (await srv.call('GET', '/api/state', undefined, null)).json;
await sleep(2200);
const code = await srv.stop();
check('SIGTERM exits cleanly (0)', code === 0, `exit ${code}`);
srv = launch(); await srv.ready();
const after = (await srv.call('GET', '/api/state', undefined, null)).json;
check('restart mid-gale restores the atmosphere block and the sensor state exactly', JSON.stringify(after.hazard.atmosphere) === JSON.stringify(before.hazard.atmosphere) && JSON.stringify(after.sandworm.sensors) === JSON.stringify(before.sandworm.sensors), `${after.hazard.atmosphere?.level} @ ${after.hazard.atmosphere?.datasetTime}`);
await srv.call('POST', '/api/sim/step');
await sleep(2200); await srv.stop();
srv = launch({ ARRAKIS_ALLOW_FIXTURES: 'false' }); await srv.ready();
const lost = (await srv.call('GET', '/api/state', undefined, null)).json;
check('restart WITHOUT the dataset: SIMULATED, no atmosphere, no stale interference flags attributed to weather', !('environment' in lost) && !('atmosphere' in lost.hazard));
await srv.stop();
console.log(failures ? `\n${failures} of ${total} checks FAILED` : `\nAll ${total} hazard runtime checks passed`);
process.exit(failures ? 1 : 0);
