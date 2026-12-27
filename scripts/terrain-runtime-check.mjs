#!/usr/bin/env node
/**
 * Runtime evidence for the PATHFINDING hybrid integration: starts the REAL server process and checks behaviour over HTTP/SSE.
 * Uses the labelled SYNTHETIC terrain fixture (ARRAKIS_ALLOW_FIXTURES=true). Real terrain needs `npm run terrain:fetch` on a
 * machine with internet access, so nothing here says anything about real elevation.
 *   node scripts/terrain-runtime-check.mjs        (exit 1 on any failure)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';

const OP = 'op-token-terrain-runtime-check';
const ADMIN = 'admin-token-terrain-runtime';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-terr-rt-'));
let port = 4900 + Math.floor(Math.random() * 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0, total = 0;
const check = (name, ok, extra = '') => { total++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); if (!ok) failures++; };

function launch(extra = {}) {
  port++;
  const env = { ...process.env, NODE_ENV: 'production', PORT: String(port), ARRAKIS_PERSIST: 'true', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '500', ARRAKIS_RATE_LIMIT: '1000000',
    ARRAKIS_DATA_DIR: dataDir, ARRAKIS_OPERATOR_TOKEN: OP, ARRAKIS_ADMIN_TOKEN: ADMIN, ARRAKIS_LEDGER_SECRET: 'ledger-secret-terrain-runtime-0123456789', ARRAKIS_ALLOW_FIXTURES: 'true', ...extra };
  const proc = spawn('node', ['--import', 'tsx', 'server/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; proc.stdout.on('data', (d) => (out += d)); proc.stderr.on('data', (d) => (out += d));
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body, token = OP) => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };
  const ready = async () => { for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/health')).ok) return true; } catch { /* retry */ } await sleep(250); } return false; };
  const stop = () => new Promise((res) => { proc.once('exit', (c) => res(c)); proc.kill('SIGTERM'); setTimeout(() => proc.kill('SIGKILL'), 5000); });
  return { base, call, ready, stop, out: () => out };
}
const get = (srv) => srv.call('GET', '/api/state', undefined, null).then((r) => r.json);
const step = async (srv, n = 1) => { let s; for (let i = 0; i < n; i++) s = (await srv.call('POST', '/api/sim/step')).json.state; return s; };
const solve = (srv, a, b, algorithm = 'astar_risk') => srv.call('POST', '/api/pathfinding/solve', { start: a, goal: b, options: { algorithm, wormRiskWeight: 1.5, waterWeight: 1 } }, null);
const A = { x: 2, y: 8 }, B = { x: 25, y: 9 };

let srv = launch();
check('server starts with fixtures allowed', await srv.ready());

// 1) SIMULATED default
await srv.call('POST', '/api/sim/reset', undefined, ADMIN);
const s0 = await get(srv);
const info0 = (await srv.call('GET', '/api/terrain-source', undefined, null)).json;
check('SIMULATED default: no geo key anywhere in the state, the fixture is listed and labelled', !('geo' in s0) && !/routeAscentM|"geo"/.test(JSON.stringify(s0)) && info0.mode === 'SIMULATED' && info0.datasets[0].kind === 'fixture' && /^SYNTHETIC TEST FIXTURE/.test(info0.datasets[0].title));
const plain = (await solve(srv, A, B)).json.result;
check('SIMULATED solve has no ascent or descent fields', !('ascentM' in plain) && !('descentM' in plain));

// 2) REAL_RELIEF with the fixture
let r = await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 3 });
check('operator can switch relief on (weight 3)', r.status === 200 && r.json.state.geo.reliefWeight === 3 && r.json.state.geo.dataset.kind === 'fixture');
const rel = (await solve(srv, A, B)).json.result;
check('relief solve returns ascent and a higher water estimate; the route differs from SIMULATED', typeof rel.ascentM === 'number' && rel.ascentM > 0 && rel.estimatedWaterL > plain.estimatedWaterL && JSON.stringify(rel.path) !== JSON.stringify(plain.path), `ascent ${rel.ascentM} m, water ${plain.estimatedWaterL} -> ${rel.estimatedWaterL} L`);
check('planar distance is not inflated by relief logic: distanceKm equals path length x 2.5', Math.abs(rel.distanceKm - Math.round(rel.path.slice(1).reduce((d, p, i) => d + Math.hypot(p.x - rel.path[i].x, p.y - rel.path[i].y) * 2.5, 0) * 10) / 10) < 1e-9);
const shortRel = (await solve(srv, A, B, 'shortest')).json.result;
await srv.call('POST', '/api/terrain-source', { mode: 'SIMULATED' });
const shortPlain = (await solve(srv, A, B, 'shortest')).json.result;
check('the Shortest policy ignores relief (same path as SIMULATED)', JSON.stringify(shortRel.path) === JSON.stringify(shortPlain.path));
await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 3 });

// 3) provenance on a live SSE snapshot
const ac = new AbortController();
const sse = await fetch(srv.base + '/api/stream', { signal: ac.signal });
const reader = sse.body.getReader(); let buf = ''; const dec = new TextDecoder();
while (!/\n\n/.test(buf.split('event: snapshot')[1] ?? '')) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); }
ac.abort();
const snap = JSON.parse(buf.split('data: ')[1].split('\n\n')[0]);
check('SSE snapshot carries geo; a fixture is entirely SIMULATED (never DERIVED or OBSERVED)', !!snap.geo && snap.geo.provenance.every((p) => p.provenance === 'SIMULATED') && /SYNTHETIC TEST FIXTURE/.test(snap.geo.dataset.title));
check('fleet, terrain classes and risk provenance rows are present', ['terrain (fictional classes)', 'cellRisk and hold thresholds', 'fleet.movement and dispatch decisions'].every((k) => snap.geo.provenance.some((p) => p.path === k)));

// 4) fleet really uses relief: dispatch -> units carry ascent and the event is consumed
await srv.call('POST', '/api/fleet/prefs', { autoDispatch: false });
await step(srv, 14);
const d = await srv.call('POST', '/api/fleet/fleet-h1/dispatch', { targetId: 'zone-gamma' });
const after = (await step(srv, 1));
const u = after.fleet.units.find((x) => x.id === 'fleet-h1');
check('a dispatched unit carries routeAscentM from relief and a route', d.status === 200 && typeof u.routeAscentM === 'number' && u.path.length > 0, `climb ${u?.routeAscentM} m`);
const sw = (await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 3 })).json.state;
const evs = sw.events.filter((e) => e.type === 'TERRAIN_SOURCE_CHANGED');
check('TERRAIN_SOURCE_CHANGED is published by the orchestrator and consumed by pathfinding', evs.length >= 1 && evs[evs.length - 1].source === 'orchestrator' && evs[evs.length - 1].consumedBy.includes('pathfinding') && /Terrain REAL_RELIEF: synthetic-fixture-ridge \(fixture,/.test(evs[evs.length - 1].summary), evs[evs.length - 1]?.summary);

// 5) safety: weight is clamped, bad bodies refused, auth enforced
check('out-of-range weight is clamped to 3; unknown dataset, extra field and wrong type are 400', (await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 99 })).json.state.geo.reliefWeight === 3
  && (await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'nope' })).status === 400
  && (await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', x: 1 })).status === 400
  && (await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 5 })).status === 400);
check('viewers cannot change the terrain source (401) but can read it', (await srv.call('POST', '/api/terrain-source', { mode: 'SIMULATED' }, null)).status === 401 && (await srv.call('GET', '/api/terrain-source', undefined, null)).status === 200);
const live = await srv.call('POST', '/api/live', { enabled: true });
check('terrain and live weather are independent: enabling live weather neither errors on terrain nor removes it', (await get(srv)).geo?.mode === 'REAL_RELIEF', `live POST ${live.status}`);
if (live.status === 200) await srv.call('POST', '/api/live', { enabled: false });

// 6) integrity
const st = await get(srv);
check('ledger integrity stays intact; no rejected payloads or loop-guard drops', st.audit.chainIntact && st.audit.anchorOk && st.audit.signatureFailures === 0 && st.bus.rejected === 0 && st.bus.loopGuardDrops === 0, `blocks ${st.audit.totalTransactions}`);
check('tamper is still detected (security engine unaffected)', (await srv.call('POST', '/api/security/inject', { kind: 'tamper' }, ADMIN)).status === 200 && (await srv.call('POST', '/api/security/audit')).json.state.audit.chainIntact === false);
await srv.call('POST', '/api/security/inject', { kind: 'restore' }, ADMIN);

// 7) back to SIMULATED
r = await srv.call('POST', '/api/terrain-source', { mode: 'SIMULATED' });
const back = r.json.state;
check('back to SIMULATED removes geo and every routeAscentM at once', r.status === 200 && !('geo' in back) && back.fleet.units.every((x) => !('routeAscentM' in x)));

// 8) persistence: SIGTERM restart restores geo; tampered layers and a missing dataset are refused
await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 2 });
await step(srv, 6);
const before = await get(srv);
await sleep(2200);
const code = await srv.stop();
check('SIGTERM exits cleanly (0)', code === 0, `exit ${code}`);
srv = launch(); await srv.ready();
const restored = await get(srv);
check('restart drops relief explicitly (reference-unavailable): the relief-blind reference world is not persisted, nothing is silently substituted',
  !('geo' in restored) && restored.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /reference-unavailable/.test(e.summary)) && restored.fleet.units.every((x) => !('routeAscentM' in x)));
check('hazard slices survive the restart exactly (continuity, no reset)', JSON.stringify(restored.sandworm.worms) === JSON.stringify(before.sandworm.worms) && restored.clock.tick >= before.clock.tick);
check('the operator can re-enable relief after the restart and the run continues', (await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge', reliefWeight: 2 })).json.state.geo?.reliefWeight === 2);
await step(srv, 2);
await sleep(2200); await srv.stop();

const file = path.join(dataDir, 'state.json');
const env = JSON.parse(fs.readFileSync(file, 'utf8'));
env.state.geo.layers.elevM[10] += 5; // tamper with the persisted elevation, leave the claimed hash alone
fs.writeFileSync(file, JSON.stringify(env));
// (1) the state file is now HMAC-signed, so a plain edit is refused as a whole by the outer layer
srv = launch(); await srv.ready();
const refusedOuter = await get(srv);
check('persisted layers edited without the key: the whole state file is refused by its signature (outer defence)', refusedOuter.clock.tick === 0 && refusedOuter.alerts.some((a) => a.key === 'state-file-signature-invalid'));
await srv.stop();
// (2) defence in depth: an attacker WITH the signing secret re-signs the edited file; the layer hash must still catch it
{
  const key = createHmac('sha256', 'ledger-secret-terrain-runtime-0123456789').update('arrakis-state-envelope-v1').digest();
  env.seq = 1_000_000; // an attacker holding the secret can choose any sequence number
  const stateJson = JSON.stringify(env.state);
  const stateSha = createHash('sha256').update(stateJson).digest('hex');
  const mac = createHmac('sha256', key).update(`state|${env.schemaVersion}|${env.savedAt}|${env.seq}|${stateSha}`).digest('hex');
  fs.writeFileSync(file, JSON.stringify({ ...env, stateSha256: stateSha, mac }));
  // the refusal above quarantined the previous seq; the counter is still <= env.seq, so the re-signed file is accepted by the outer layer
}
srv = launch(); await srv.ready();
const tampered = await get(srv);
check('persisted layers altered AND re-signed (secret compromised): relief is still dropped (integrity-failed), the run continues on SIMULATED terrain', !('geo' in tampered) && tampered.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /integrity-failed/.test(e.summary)) && tampered.fleet.units.every((x) => !('routeAscentM' in x)));
check('the server stays up and ticking after the refusal', (await step(srv, 2)).clock.tick > tampered.clock.tick);
await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge' });
await sleep(2200); await srv.stop();

srv = launch({ ARRAKIS_ALLOW_FIXTURES: 'false' }); await srv.ready();
const lost = await get(srv);
check('restart WITHOUT the dataset: SIMULATED, with a dataset-unavailable event; no silent substitution', !('geo' in lost) && lost.events.some((e) => e.type === 'TERRAIN_SOURCE_CHANGED' && /dataset-unavailable/.test(e.summary)));
check('with fixtures off nothing is listed and selecting the fixture is refused', (await srv.call('GET', '/api/terrain-source', undefined, null)).json.datasets.length === 0 && (await srv.call('POST', '/api/terrain-source', { mode: 'REAL_RELIEF', datasetId: 'synthetic-fixture-ridge' })).status === 400);
await srv.stop();
console.log(failures ? `\n${failures} of ${total} checks FAILED` : `\nAll ${total} terrain runtime checks passed`);
process.exit(failures ? 1 : 0);
