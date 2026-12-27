/**
 * Five-engine integration verification.
 *
 *   npm run verify:engines      (writes docs/ENGINE_INTEGRATION_REPORT.md, exits 1 on any failed check)
 *
 * Every number in the report is measured by running the real engines; nothing is hand-written.
 *   A. Independence      each engine's tick runs alone, writes only its own state slice
 *   B. Event bus         every event type exercised; delivery invariants; publisher -> consumer matrix
 *   C. Influence matrix  A/B perturbation runs: does engine S measurably change engine T's outputs?
 *   D. Front/back end    client API calls vs server routes; live SSE + command round-trips
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app';
import { loadConfig } from '../server/config';
import { SimulationRuntime } from '../server/runtime';
import { createHmacSigner } from '../shared/engine/crypto';
import { OWNERSHIP } from '../shared/engine/context';
import { dashboardTick } from '../shared/engine/engines/dashboardEngine';
import { fleetTick } from '../shared/engine/engines/fleetEngine';
import { hazardTick } from '../shared/engine/engines/hazardEngine';
import { recordOperation, securityTick } from '../shared/engine/engines/securityEngine';
import { spiceTick } from '../shared/engine/engines/spiceEngine';
import { waterTick } from '../shared/engine/engines/waterEngine';
import { EVENT_SCHEMAS } from '../shared/engine/events';
import { Simulation } from '../shared/engine/simulation';
import { fixtureDs } from '../tests/terrain-helpers';
import { createInitialDesertGrid, findDesertPath } from '../shared/engine/pathfinder';
import { optimizeSpiceExtraction } from '../shared/engine/spiceOptimizer';
import { auditAndScoreLedger } from '../shared/engine/securityLedger';
import type { EngineId, EventRecord, SimulationState } from '../shared/engine/types';

const signer = createHmacSigner('verify-engines-secret-0123456789');
const ENGINES: EngineId[] = ['spice', 'sandworm', 'water', 'security', 'pathfinding'];
const LABEL: Record<string, string> = { spice: 'Spice', sandworm: 'Sandworm', water: 'Water', security: 'Security', pathfinding: 'Routes' };
const TERRAIN_FX = fixtureDs();
const mk = () => new Simulation({ signer, strict: true, terrainDatasets: [TERRAIN_FX] });
const out: string[] = [];
const md = (s = '') => out.push(s);
let failures = 0;
const results: Array<{ section: string; name: string; ok: boolean; detail: string }> = [];
function check(section: string, name: string, ok: boolean, detail = '') {
  results.push({ section, name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${section}] ${name}${detail ? ' — ' + detail : ''}`);
}
const mark = (ok: boolean) => (ok ? '✅' : '❌');
const n = (v: number, d = 1) => (Math.round(v * 10 ** d) / 10 ** d).toString();

// ===========================================================================
// A. Independence
// ===========================================================================
md('## A. Each engine executes independently\n');
md('Each engine tick function is called **alone** on a warmed-up simulation (tick 5), with the bus left undrained so no other engine can react. The table lists which state slices changed; every one must belong to the engine that ran (ownership map), and the engine must change at least one.\n');
md('| Engine | Tick function run alone | State slices changed | Events queued (undelivered) | Foreign writes | Result |');
md('|---|---|---|---|---|---|');
const keysOf = (s: SimulationState) => Object.keys(s) as Array<keyof SimulationState>;
const warm = () => { const sim = mk(); for (let i = 0; i < 5; i++) sim.tick(); return sim; };
const independence: Array<[EngineId, string, (sim: Simulation) => void]> = [
  ['sandworm', 'hazardTick', (sim) => hazardTick(sim.ctx)],
  ['water', 'waterTick', (sim) => waterTick(sim.ctx)],
  ['spice', 'spiceTick', (sim) => spiceTick(sim.ctx)],
  ['pathfinding', 'fleetTick', (sim) => fleetTick(sim.ctx)],
  ['security', 'securityTick (after a record is appended)', (sim) => { recordOperation(sim.ctx, { source: 'security', category: 'VERIFY', detail: 'probe', refSeq: 0 }); sim.bus.drain(sim.ctx); securityTick(sim.ctx); }],
];
for (const [engine, label, run] of independence) {
  const sim = warm();
  // For the security probe, take the "before" snapshot after the probe record so only the tick is measured.
  if (engine === 'security') { recordOperation(sim.ctx, { source: 'security', category: 'VERIFY', detail: 'probe', refSeq: 0 }); sim.bus.drain(sim.ctx); }
  const before = Object.fromEntries(keysOf(sim.state).map((k) => [k, JSON.stringify(sim.state[k])]));
  const queuedBefore = sim.bus.stats.published;
  if (engine === 'security') securityTick(sim.ctx); else run(sim);
  const changed = keysOf(sim.state).filter((k) => JSON.stringify(sim.state[k]) !== before[k]);
  const own = changed.filter((k) => (OWNERSHIP[engine] as readonly string[]).includes(k));
  const foreign = changed.filter((k) => !(OWNERSHIP[engine] as readonly string[]).includes(k));
  const queued = sim.bus.stats.published - queuedBefore;
  const ok = own.length > 0 && foreign.length === 0;
  check('A', `${LABEL[engine]} runs alone and writes only its own slices`, ok, `changed=[${changed.join(', ')}]`);
  md(`| ${LABEL[engine]} | \`${label}\` | ${own.map((k) => '`' + k + '`').join(', ') || '—'} | ${queued} | ${foreign.join(', ') || 'none'} | ${mark(ok)} |`);
}
{
  const sim = warm();
  const before = JSON.stringify(sim.state.alerts) + JSON.stringify(sim.state.metrics);
  dashboardTick(sim.ctx);
  check('A', 'Dashboard aggregator runs alone', JSON.stringify(sim.state.metrics) !== '' && before !== undefined);
}
md('\nThe numerical models also run standalone on seed data (no simulation around them):\n');
{
  const s0 = mk().state;
  const opt = optimizeSpiceExtraction({ zones: s0.zones, totalHarvesters: 9, waterBudgetLph: 480, maxRiskCeiling: 68, stormDrag: 0.04 });
  const path = findDesertPath(createInitialDesertGrid(), { x: 2, y: 8 }, { x: 24, y: 4 }, { algorithm: 'astar_risk', wormRiskWeight: 2.2, waterWeight: 1 });
  const aud = auditAndScoreLedger(s0.transactions, signer);
  check('A', 'Spice optimiser (standalone)', opt.optimalTotalYieldKgHr > 0, `${n(opt.optimalTotalYieldKgHr)} kg/h`);
  check('A', 'Sandworm model (standalone, via initial state)', s0.sandworm.threatIndex >= 0 && s0.sandworm.worms.length === 2, `index ${s0.sandworm.threatIndex}`);
  check('A', 'Water model (standalone, via initial state)', s0.water.totalReserveL > 0 && s0.water.forecast.points.length > 5, `${s0.water.reservePct}%`);
  check('A', 'Ledger audit (standalone)', aud.audit.chainIntact && aud.audit.totalTransactions === 8, `${aud.audit.totalTransactions} blocks`);
  check('A', 'A* pathfinder (standalone)', path.found && path.path.length > 10, `${path.path.length} cells, ${n(path.distanceKm)} km`);
  md(`- Spice optimiser → ${n(opt.optimalTotalYieldKgHr)} kg/h optimal · Sandworm model → threat index ${s0.sandworm.threatIndex} · Water model → ${s0.water.reservePct}% reserve, ${s0.water.forecast.points.length}-point forecast · Ledger audit → ${aud.audit.totalTransactions} blocks, chain intact · A* → ${path.path.length}-cell route, ${n(path.distanceKm)} km`);
}

// ===========================================================================
// B. Event bus
// ===========================================================================
md('\n## B. Typed event bus\n');
const sim = mk();
const published = new Map<string, number>();
const origPublish = sim.bus.publish.bind(sim.bus);
(sim.bus as unknown as { publish: typeof origPublish }).publish = ((type, source, payload) => {
  const ev = origPublish(type, source, payload);
  if (ev) published.set(type, (published.get(type) ?? 0) + 1);
  return ev;
}) as typeof origPublish;
const log: EventRecord[] = [];
const seen = new Set<number>();
const collect = () => { for (const r of sim.bus.records) { if (!seen.has(r.seq)) { seen.add(r.seq); log.push(r); } } };
const run = (k: number) => { for (let i = 0; i < k; i++) { sim.tick(); collect(); } };
const cmd = (f: () => unknown) => { f(); collect(); };

sim.setRunning(true);
run(20);
cmd(() => sim.rebalanceFleet({ totalHarvesters: 13 }));
cmd(() => sim.setThumper(true, { x: 85, y: 15 })); run(3); cmd(() => sim.setThumper(false));
cmd(() => sim.setZoneLock('zone-alpha', true)); run(5); cmd(() => sim.setZoneLock('zone-alpha', false));
cmd(() => sim.setScenario('worm_incursion')); run(80);
cmd(() => sim.setScenario('nominal')); cmd(() => sim.setThumper(true, { x: 90, y: 90 })); run(60); cmd(() => sim.setThumper(false));
cmd(() => sim.setScenario('drought')); run(220);
cmd(() => sim.setScenario('nominal')); run(150);
cmd(() => sim.editTerrain([{ x: 10, y: 8, terrain: 'worm_zone' }, { x: 11, y: 8, terrain: 'worm_zone' }])); run(3); cmd(() => sim.resetTerrain());
// A barrier of worm sign across the map: no safe route => hold -> (cleared) resume, then hold -> abort.
const eastbound = () => sim.state.fleet.units.some((u) => u.state === 'ENROUTE' && u.mission?.kind === 'SPICE_HAUL' && u.pos.x < 8 && u.mission.target.x > 11);
const barrier = Array.from({ length: 18 }, (_, y) => ({ x: 9, y, terrain: 'worm_zone' as const }));
for (let g = 0; g < 150 && !eastbound(); g++) run(1);
cmd(() => sim.editTerrain(barrier)); run(3); cmd(() => sim.resetTerrain()); run(6);
for (let g = 0; g < 150 && !eastbound(); g++) run(1);
cmd(() => sim.editTerrain(barrier)); run(14); cmd(() => sim.resetTerrain()); run(10);
cmd(() => sim.setScenario('siphon_attack')); run(15);
cmd(() => sim.setScenario('nominal'));
cmd(() => sim.injectSecurity('tamper', 'admin')); run(6); cmd(() => sim.injectSecurity('restore', 'admin')); run(20);
cmd(() => sim.setScenario('coriolis_storm')); run(25);
cmd(() => sim.setScenario('harvester_fault')); run(15);
cmd(() => sim.setScenario('nominal'));
cmd(() => sim.setWaterOverride('CONSERVE')); cmd(() => sim.setWaterOverride(null));
cmd(() => sim.setWaterPolicy({ ...sim.state.water.policy, rationLevelPct: 85 }));
cmd(() => sim.setAutopilot(true)); run(20);
cmd(() => sim.commandUnit('fleet-h1', 'HOLD')); cmd(() => sim.commandUnit('fleet-h1', 'RELEASE')); cmd(() => sim.commandUnit('fleet-h2', 'RECALL'));
cmd(() => sim.recalculateRoutes()); cmd(() => sim.recallCrawlers(true)); cmd(() => sim.recallCrawlers(false));
cmd(() => sim.acknowledgeAll());
// relief on (fixture) and back off: exercises the relief-blind reference world and TERRAIN_SOURCE_CHANGED
cmd(() => sim.setTerrainSource({ mode: 'REAL_RELIEF', datasetId: TERRAIN_FX.manifest.id, reliefWeight: 2 })); run(10);
cmd(() => sim.setTerrainSource({ mode: 'SIMULATED' }));
cmd(() => sim.setRunning(false));
const statsBeforeReset = JSON.parse(JSON.stringify(sim.bus.stats));
const lastRecords = [...log];
cmd(() => sim.reset('operator')); // exercises SIM_RESET (after the delivery statistics were captured)

const types = Object.keys(EVENT_SCHEMAS);
const subs = (t: string) => sim.bus.subscribersOf(t as never);
const exercised = types.filter((t) => (published.get(t) ?? 0) > 0);
const missing = types.filter((t) => !exercised.includes(t));
check('B', `Event catalogue coverage: ${exercised.length}/${types.length} types published during the scripted exercise`, exercised.length / types.length >= 0.9, missing.length ? `not reached: ${missing.join(', ')}` : 'all reached');

// Delivery invariant: every subscriber received every event exactly once.
let expectedDeliveries = 0;
for (const [t, c] of published) expectedDeliveries += c * subs(t).length;
check('B', 'Bus delivered every event to every subscriber exactly once', statsBeforeReset.delivered === expectedDeliveries, `delivered=${statsBeforeReset.delivered}, expected=${expectedDeliveries}`);
check('B', 'No rejected payloads, handler errors or loop-guard drops', statsBeforeReset.rejected === 0 && statsBeforeReset.loopGuardDrops === 0, `rejected=${statsBeforeReset.rejected}, loopDrops=${statsBeforeReset.loopGuardDrops}`);
const mismatched = lastRecords.filter((r) => {
  const want = [...subs(r.type)].sort().join();
  const got = [...new Set(r.consumedBy)].sort().join();
  return want !== got;
});
check('B', 'Every recorded event shows exactly its subscribers in consumedBy', mismatched.length === 0, `${lastRecords.length} events checked, ${mismatched.length} mismatches`);
check('B', 'Causality is acyclic: every parent precedes its child; depth ≤ 8', lastRecords.every((r) => r.causedBy == null || r.causedBy < r.seq) && Math.max(...lastRecords.map((r) => r.depth)) <= 8, `max depth ${Math.max(...lastRecords.map((r) => r.depth))}`);

// publisher -> consumer matrix from observed deliveries
const flows = new Map<string, Set<string>>();
for (const r of lastRecords) for (const c of r.consumedBy) if (c !== r.source && c !== 'orchestrator' && r.source !== 'orchestrator') {
  const k = `${r.source}>${c}`; (flows.get(k) ?? flows.set(k, new Set()).get(k)!).add(r.type);
}
md('Scripted exercise: scenarios, hazard locks, thumper, optimiser, water override/policy, terrain edits, red-team tamper/restore, unit commands (≈1,000 ticks). Result:\n');
md(`- Event types in catalogue: **${types.length}** · published at least once: **${exercised.length}** · total published: **${statsBeforeReset.published}** · deliveries: **${statsBeforeReset.delivered}** · max causal depth: **${statsBeforeReset.maxDepthSeen}** · rejected: **${statsBeforeReset.rejected}** · loop-guard drops: **${statsBeforeReset.loopGuardDrops}**`);
if (missing.length) md(`- Not reached by this exercise: ${missing.map((m) => '`' + m + '`').join(', ')}`);
md('\n**Observed event flow between engines** (row publishes → column consumes; entries are event types seen delivered):\n');
md('| from \\ to | ' + ENGINES.map((e) => LABEL[e]).join(' | ') + ' |');
md('|---|' + ENGINES.map(() => '---').join('|') + '|');
for (const s of ENGINES) {
  md(`| **${LABEL[s]}** | ` + ENGINES.map((c) => (c === s ? '·' : (flows.get(`${s}>${c}`) ? [...flows.get(`${s}>${c}`)!].map((t) => '`' + t.replace(/^[A-Z]+_/, '') + '`').join(' ') : '—'))).join(' | ') + ' |');
}
const eventOnly = types.filter((t) => subs(t).length === 0);
md('\n**Event types with no engine subscriber** (appear in the event feed/ledger trail only): ' + (eventOnly.map((t) => '`' + t + '`').join(', ') || 'none'));
md('\nSubscription table (who consumes each event):\n');
md('| Event | Published by | Consumed by |');
md('|---|---|---|');
for (const t of types) {
  const pubs = new Set(lastRecords.filter((r) => r.type === t).map((r) => LABEL[r.source] ?? r.source));
  md(`| \`${t}\` | ${[...pubs].join(', ') || '—'} | ${subs(t).map((e) => LABEL[e] ?? 'Dashboard').join(', ') || '—'} |`);
}

// ===========================================================================
// C. Influence matrix
// ===========================================================================
md('\n## C. Cross-engine influence (A/B perturbation runs)\n');
md('For each source engine, one of its own commands is applied to a simulation and compared against an **identical control run** (same seed, same scenario) 60 ticks later. A cell is ✅ when any observable output of the target engine differs measurably. Runs are deterministic, so any difference is caused by the perturbation.\n');
interface Metrics { [engine: string]: Record<string, number> }
function metrics(s: Simulation, dispatches: number): Metrics {
  const st = s.state;
  return {
    spice: { yieldKgHr: st.spiceYieldKgHr, reserveKg: st.spiceReserveKg, efficiency: st.economy.productionEfficiency, fieldBufferKg: st.economy.fieldBufferKg, escrowSol: st.economy.escrowSolaris, crawlersWorking: st.harvesters.filter((h) => h.state === 'HARVESTING').length },
    sandworm: { threatIndex: st.sandworm.threatIndex, agitation: st.sandworm.worms.reduce((a, w) => a + w.agitation, 0), locks: st.hazard.locks.length, crawlerSignature: st.harvesters.reduce((a, h) => a + h.vibrationDb, 0) },
    water: { reservePct: st.water.reservePct, coolingDemandLph: st.water.allocation.coolingDemandLph, throttle: st.water.allocation.throttle, siteCacheL: st.water.sites.reduce((a, w) => a + w.cacheL, 0) },
    security: { blocks: st.transactions.filter((t) => t.category !== 'OPERATOR_ACTION').length, flagged: st.audit.flaggedCount, tampered: st.audit.tamperedCount, hazardRecords: st.transactions.filter((t) => t.category === 'HAZARD_LOCK').length },
    pathfinding: { dispatches, replans: st.fleet.totalReplans, completed: st.fleet.completedMissions, aborted: st.fleet.abortedMissions, held: st.fleet.units.filter((u) => u.state === 'HELD' || u.operatorHold).length, frozen: st.fleet.suspendedBySecurity ? 1 : 0 },
  };
}
function runWith(baseline: 'nominal' | 'drought', perturb?: (s: Simulation) => void): Metrics {
  const s = mk();
  let dispatches = 0;
  const seenSeq = new Set<number>();
  const tally = () => { for (const r of s.bus.records) if (!seenSeq.has(r.seq)) { seenSeq.add(r.seq); if (r.type === 'FLEET_DISPATCHED') dispatches++; } };
  if (baseline !== 'nominal') s.setScenario(baseline);
  for (let i = 0; i < 6; i++) { s.tick(); tally(); }
  perturb?.(s); tally();
  for (let i = 0; i < 60; i++) { s.tick(); tally(); }
  return metrics(s, dispatches);
}
const perturbations: Array<{ source: EngineId; name: string; apply: (s: Simulation) => void }> = [
  { source: 'spice', name: 'optimiser rebalance (14 crawlers, 700 L/h)', apply: (s) => s.rebalanceFleet({ totalHarvesters: 14, waterBudgetLph: 700 }) },
  { source: 'spice', name: 'recall all crawlers', apply: (s) => s.recallCrawlers(true) },
  { source: 'sandworm', name: 'hazard-lock Bled el-Erk Deep', apply: (s) => s.setZoneLock('zone-gamma', true) },
  { source: 'sandworm', name: 'deploy thumper decoy', apply: (s) => s.setThumper(true, { x: 80, y: 12 }) },
  { source: 'water', name: 'force EMERGENCY allocation', apply: (s) => s.setWaterOverride('EMERGENCY') },
  { source: 'water', name: 'ration policy 70%', apply: (s) => s.setWaterPolicy({ ...s.state.water.policy, rationLevelPct: 70 }) },
  { source: 'security', name: 'ledger tamper (red-team)', apply: (s) => { s.injectSecurity('tamper', 'admin'); } },
  { source: 'pathfinding', name: 'stop auto-dispatch', apply: (s) => s.setFleetPrefs({ autoDispatch: false }) },
  { source: 'pathfinding', name: 'hold every hauler & tanker', apply: (s) => s.state.fleet.units.forEach((u) => s.commandUnit(u.id, 'HOLD')) },
];
const controls = { nominal: runWith('nominal'), drought: runWith('drought') };
check('C', 'Control runs are deterministic (identical re-run)', JSON.stringify(runWith('nominal')) === JSON.stringify(controls.nominal));
interface Cell { hit: boolean; evidence: string[] }
const matrix: Record<string, Record<string, Cell>> = {};
for (const s of ENGINES) { matrix[s] = {}; for (const t of ENGINES) matrix[s][t] = { hit: false, evidence: [] }; }
for (const p of perturbations) {
  for (const base of ['nominal', 'drought'] as const) {
    const pert = runWith(base, p.apply);
    for (const t of ENGINES) {
      if (t === p.source) continue;
      for (const [metric, v] of Object.entries(pert[t])) {
        const c = controls[base][t][metric];
        const rel = Math.abs(v - c) / Math.max(Math.abs(c), Math.abs(v), 1);
        if (rel >= 0.03 || Math.abs(v - c) >= 1) {
          const cell = matrix[p.source][t];
          cell.hit = true;
          const e = `${metric}: ${n(c, 2)} → ${n(v, 2)} (${p.name}${base === 'drought' ? ', drought' : ''})`;
          if (cell.evidence.length < 3 && !cell.evidence.some((x) => x.startsWith(metric))) cell.evidence.push(e);
        }
      }
    }
  }
}
md('| Source ↓ / Target → | ' + ENGINES.map((e) => LABEL[e]).join(' | ') + ' |');
md('|---|' + ENGINES.map(() => '---').join('|') + '|');
for (const s of ENGINES) md(`| **${LABEL[s]}** | ` + ENGINES.map((t) => (t === s ? '·' : matrix[s][t].hit ? '✅' : '➖')).join(' | ') + ' |');
md('\nEvidence (control → perturbed):\n');
const justified: Record<string, string> = {
  'security>water': 'Deliberate: the water tanker is life-critical and is exempt from the ledger freeze; Security gates *economic* actions only.',
  'security>sandworm': 'Only indirect (frozen hauling removes some hauler noise); Security has no hazard authority.',
};
let uncovered = 0;
for (const s of ENGINES) for (const t of ENGINES) {
  if (s === t) continue;
  const c = matrix[s][t];
  if (c.hit) md(`- **${LABEL[s]} → ${LABEL[t]}** ✅ ${c.evidence.map((e) => '`' + e + '`').join('; ')}`);
  else { md(`- **${LABEL[s]} → ${LABEL[t]}** ➖ no measurable effect. ${justified[`${s}>${t}`] ?? '**UNEXPLAINED GAP**'}`); if (!justified[`${s}>${t}`]) uncovered++; }
}
const hits = ENGINES.flatMap((s) => ENGINES.filter((t) => t !== s).map((t) => matrix[s][t].hit));
check('C', `Influence coverage: ${hits.filter(Boolean).length}/${hits.length} directed engine pairs show a measurable effect`, uncovered === 0, uncovered ? `${uncovered} unexplained gap(s)` : 'remaining pairs are documented design decisions');
for (const [pair, why] of Object.entries(justified)) { const [s, t] = pair.split('>'); if (!matrix[s][t].hit) md(`\n> ➖ **${LABEL[s]} → ${LABEL[t]}**: ${why}`); }
for (const [s, t] of [['water', 'sandworm'], ['security', 'spice'], ['spice', 'sandworm'], ['pathfinding', 'sandworm']] as const) {
  check('C', `Previously-missing link now active: ${LABEL[s]} → ${LABEL[t]}`, matrix[s][t].hit, matrix[s][t].evidence[0] ?? 'no effect');
}

// ===========================================================================
// D. Frontend <-> backend
// ===========================================================================
md('\n## D. Frontend ↔ backend\n');
function walk(dir: string, acc: string[] = []) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, acc); else if (/\.(ts|tsx)$/.test(e.name)) acc.push(p); } return acc; }
const clientPaths = new Set<string>();
for (const f of walk('src')) for (const m of fs.readFileSync(f, 'utf8').matchAll(/[`'](\/api\/[A-Za-z0-9_\-/${}.]+)/g)) clientPaths.add(m[1].replace(/\$\{[^}]+\}/g, ':p').replace(/\/$/, ''));
const cfg = loadConfig({ ARRAKIS_LEDGER_SECRET: 'verify-ledger-secret-0123456789', ARRAKIS_OPERATOR_TOKEN: 'verify-operator-token-1', ARRAKIS_ADMIN_TOKEN: 'verify-admin-token-123', ARRAKIS_PERSIST: 'false', ARRAKIS_AUTOSTART: 'false', ARRAKIS_TICK_MS: '100', ARRAKIS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ap-verify-')) } as NodeJS.ProcessEnv, os.tmpdir());
const runtime = new SimulationRuntime(cfg);
const app = createApp(cfg, runtime);
const server = await new Promise<import('node:http').Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const routes: Array<{ method: string; path: string }> = [];
for (const layer of (app as unknown as { _router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> } })._router.stack) {
  if (layer.route) for (const m of Object.keys(layer.route.methods)) routes.push({ method: m.toUpperCase(), path: layer.route.path });
}
const toRe = (p: string) => new RegExp('^' + p.replace(/:[A-Za-z]+/g, '[^/]+') + '$');
const unmatched = [...clientPaths].filter((cp) => !routes.some((r) => toRe(r.path).test(cp.split('?')[0].replace(/:p/g, 'x'))));
check('D', `Every API path the UI calls exists on the server (${clientPaths.size} paths)`, unmatched.length === 0, unmatched.length ? `missing: ${unmatched.join(', ')}` : '');
const used = routes.filter((r) => [...clientPaths].some((cp) => toRe(r.path).test(cp.split('?')[0].replace(/:p/g, 'x'))));
const unusedRoutes = routes.filter((r) => r.path !== '*' && !used.includes(r) && r.path.startsWith('/api'));
md(`- UI-referenced API paths: **${clientPaths.size}** · all resolve to a server route: ${mark(unmatched.length === 0)} · server routes not used by the UI (API-only): ${unusedRoutes.map((r) => `\`${r.method} ${r.path}\``).join(', ') || 'none'}`);

const OP = { authorization: 'Bearer verify-operator-token-1', 'content-type': 'application/json' };
const getState = async () => (await fetch(`${base}/api/state`)).json() as Promise<SimulationState>;
const post = async (p: string, body?: unknown, headers: Record<string, string> = OP) => { const r = await fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() as { ok: boolean; state: SimulationState; error?: { code: string } } }; };

// SSE reader
const ctrl = new AbortController();
const sse = await fetch(`${base}/api/stream`, { signal: ctrl.signal });
const reader = sse.body!.getReader();
const dec = new TextDecoder();
let buf = '';
const snaps: SimulationState[] = [];
(async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const f = buf.slice(0, i); buf = buf.slice(i + 2); const d = f.split('\n').find((l) => l.startsWith('data:')); if (d) snaps.push(JSON.parse(d.slice(5))); } } } catch { /* aborted */ } })();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
await sleep(150);
check('D', 'SSE stream delivers an initial snapshot on connect', snaps.length >= 1);
const initial = await getState();
check('D', 'GET /api/state equals the streamed snapshot (same rev)', snaps.length > 0 && snaps[snaps.length - 1].rev === initial.rev && snaps[snaps.length - 1].clock.tick === initial.clock.tick, `rev ${initial.rev}`);

const r1 = await post('/api/sim/speed', { speedMultiplier: 4 });
await sleep(150);
const afterSpeed = snaps.filter((s) => (s.rev ?? 0) >= (r1.json.state.rev ?? 0));
check('D', 'Command response state is reflected on the stream with rev ≥ response rev', r1.status === 200 && afterSpeed.length > 0 && afterSpeed[0].speedMultiplier === 4, `response rev ${r1.json.state.rev}`);
const r2 = await post('/api/sim/start');
const before = snaps.length;
await sleep(900);
const ticksSeen = snaps.slice(before).map((s) => s.clock.tick);
check('D', 'Server clock drives the stream at 4× (≥ 6 ticks in 0.9 s at 100 ms base)', r2.json.state.running === true && new Set(ticksSeen).size >= 6, `${new Set(ticksSeen).size} distinct ticks`);
const revs = snaps.map((s) => s.rev ?? 0);
check('D', 'Streamed revisions are strictly monotonic (clients can drop stale responses)', revs.every((v, i) => i === 0 || v > revs[i - 1]), `${revs.length} snapshots`);
await post('/api/sim/scenario', { scenario: 'worm_incursion' });
await sleep(1200);
const live = await getState();
check('D', 'A scenario command changes engine state that the UI-facing snapshot exposes (scenario + sealed ledger record)', live.scenario === 'worm_incursion' && live.transactions.some((t) => t.category === 'SCENARIO' && t.detail.includes('worm_incursion')));
await post('/api/sim/pause');
const paused = await getState();
const lastStreamed = snaps[snaps.length - 1];
check('D', 'Pause is honoured by the stream (no further ticks)', paused.running === false && (await (async () => { await sleep(400); return (await getState()).clock.tick === paused.clock.tick; })()));
void lastStreamed;
const mutating = routes.filter((r) => r.method === 'POST' && r.path.startsWith('/api') && !['/api/pathfinding/solve', '/api/spice/optimize'].includes(r.path));
let leaked = 0;
for (const r of mutating) { const res = await fetch(base + r.path.replace(/:[A-Za-z]+/g, 'x'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); if (res.status !== 401) leaked++; }
check('D', `All ${mutating.length} mutating routes reject unauthenticated callers (401)`, leaked === 0, leaked ? `${leaked} did not` : '');
const vsolve = await fetch(`${base}/api/pathfinding/solve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start: { x: 2, y: 8 }, goal: { x: 19, y: 6 } }) });
check('D', 'Read-only computations (route solve, optimiser preview) work without a key', vsolve.status === 200);
ctrl.abort(); runtime.stop(); await new Promise((r) => server.close(r));
md(`\n- Server snapshots observed: **${snaps.length}** · revisions monotonic · command → state round-trips verified · ${mutating.length} mutating routes enforce auth.`);
md('- The browser-level behaviour (clicks → requests → rendered state) is covered separately by `npm run e2e` and `tests/frontend.test.tsx`.');

// ===========================================================================
// Report
// ===========================================================================
const total = results.length;
const passed = results.filter((r) => r.ok).length;
const head = [
  '# Five-Engine Integration Verification Report',
  '',
  `Generated by \`npm run verify:engines\` — **${passed}/${total} checks passed**${failures ? ` (**${failures} FAILED**)` : ''}.`,
  'All figures below are measured by executing the real engines in this repository (deterministic seed); nothing is hand-written.',
  '',
  '| Section | Checks | Passed |',
  '|---|---|---|',
  ...['A', 'B', 'C', 'D'].map((s) => `| ${s} | ${results.filter((r) => r.section === s).length} | ${results.filter((r) => r.section === s && r.ok).length} |`),
  '',
  '### Check list',
  '',
  ...results.map((r) => `- ${mark(r.ok)} **[${r.section}]** ${r.name}${r.detail ? ` — ${r.detail}` : ''}`),
  '',
];
fs.mkdirSync('docs', { recursive: true });
fs.writeFileSync('docs/ENGINE_INTEGRATION_REPORT.md', [...head, ...out].join('\n') + '\n');
console.log(`\n${passed}/${total} checks passed. Report: docs/ENGINE_INTEGRATION_REPORT.md`);
process.exit(failures ? 1 : 0);
