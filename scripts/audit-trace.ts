/**
 * Verification-only trace (no state is modified in the product). Drives real scenarios through the real
 * Simulation in strict mode and prints measured cause -> effect chains per engine pair.
 */
import { Trace, makeSim } from '../tests/helpers';
import type { EngineId } from '../shared/engine/types';

const out: string[] = [];
const say = (s = '') => { out.push(s); console.log(s); };
const snapKeys = (s: any) => ({
  tick: s.clock.tick, cycle: s.cycle, sol: s.sol, ts: s.timestamp,
  threat: s.hazard.threatIndex ?? s.hazard.threatLevel, mode: s.water.allocation.mode, throttle: +s.water.allocation.throttle.toFixed(2),
  reserve: +s.water.reservePct.toFixed(1), yield: +s.spiceYieldKgHr.toFixed(1), eff: +s.economy.productionEfficiency.toFixed(3),
  ledger: s.transactions.length, intact: s.audit.chainIntact, integrity: s.audit.integrityScorePct, anchorOk: s.audit.anchorOk, fleetSuspended: s.fleet.suspendedBySecurity,
});

function chain(t: Trace, root: string, label: string) {
  const r = t.of(root).at(-1);
  if (!r) { say(`  ${label}: root event ${root} NOT observed`); return; }
  const d = t.descendants(r.seq);
  const by = new Map<string, Set<string>>();
  for (const e of d) { const k = `${e.source}:${e.type}`; (by.get(k) ?? by.set(k, new Set()).get(k)!).add(e.consumedBy.join('+') || '-'); }
  say(`  ${label}: ${root}#${r.seq} (${r.source}) consumed by [${r.consumedBy.join(', ')}] -> ${d.length} downstream events`);
  for (const [k, c] of [...by].slice(0, 8)) say(`      ${k} -> [${[...c].join(' | ')}]`);
}

// ---------- 1. Clock/time synchronisation
{
  const sim = makeSim(); const t = new Trace(sim);
  say('## 1. Time synchronisation (one clock, all engines)');
  let bad = 0; let prev = sim.state.clock.tick;
  for (let i = 0; i < 120; i++) {
    t.tick();
    const s = sim.state;
    if (s.clock.tick !== prev + 1) bad++;
    prev = s.clock.tick;
    const stamps = new Set([...(s.transactions.slice(-3).map((x: any) => x.timestamp ?? s.timestamp))]);
    if (s.timestamp !== sim.ctx.timestamp()) bad++;
  }
  const ticks = t.of('CLOCK_TICK');
  say(`  120 ticks: tick monotonic & contiguous violations=${bad}; CLOCK_TICK events=${ticks.length}; every CLOCK_TICK consumed by [${[...new Set(ticks.map((e) => e.consumedBy.join('+')))].join(' | ')}]`);
  say(`  final: tick ${sim.state.clock.tick}, cycle ${sim.state.cycle}, sol ${sim.state.sol}, ${sim.state.timestamp}`);
}

// ---------- 2. Scenario changes reach all dependents
for (const sc of ['coriolis_storm', 'worm_incursion', 'drought', 'harvester_fault', 'siphon_attack'] as const) {
  const sim = makeSim(); const t = new Trace(sim); t.tick(5);
  const a = snapKeys(sim.state);
  sim.setScenario(sc, undefined, 'operator'); t.collect(); t.tick(25);
  const b = snapKeys(sim.state);
  const sc_ev = t.of('SCENARIO_CHANGED').at(-1)!;
  say(`\n## 2. Scenario -> ${sc}`);
  say(`  SCENARIO_CHANGED consumed by [${sc_ev.consumedBy.join(', ')}]`);
  say(`  before ${JSON.stringify(a)}`); say(`  after  ${JSON.stringify(b)}`);
  const touched = new Set<EngineId | string>(); for (const e of t.log) if (e.seq >= sc_ev.seq) touched.add(e.source);
  say(`  engines that published events after the scenario: ${[...touched].join(', ')}`);
  const sealed = sim.state.transactions.filter((x: any) => JSON.stringify(x).includes('SCENARIO')).length;
  say(`  ledger records mentioning the scenario: ${sealed}`);
}

// ---------- 3. Resource constraint propagation
{
  const sim = makeSim(); const t = new Trace(sim); t.tick(3);
  const a = snapKeys(sim.state);
  sim.setWaterOverride('EMERGENCY', 'operator'); t.collect(); t.tick(2);
  const b = snapKeys(sim.state);
  say('\n## 3. Water EMERGENCY override -> spice / fleet / hazard / dashboard');
  say(`  before ${JSON.stringify(a)}`); say(`  after  ${JSON.stringify(b)}`);
  chain(t, 'WATER_ALLOCATION_CHANGED', 'chain');
  say(`  spice limiter loss (kg/h): ${JSON.stringify(sim.state.economy.limiterLossKgHr)}; zones water-limited: ${sim.state.zones.filter((z: any) => z.limiters.includes('WATER')).length}`);
  say(`  dashboard alerts now: ${sim.state.alerts.slice(0, 3).map((x: any) => x.title ?? x.message ?? x.id).join(' | ')}`);
}

// ---------- 4. Hazard lock chain
{
  const sim = makeSim(); const t = new Trace(sim);
  sim.setScenario('worm_incursion', undefined, 'operator'); t.collect();
  const ok = t.until(() => t.of('HAZARD_LOCK_ENGAGED').length > 0, 150);
  say('\n## 4. Sandworm HAZARD_LOCK_ENGAGED chain');
  say(`  lock observed: ${ok} at tick ${sim.state.clock.tick}`);
  chain(t, 'HAZARD_LOCK_ENGAGED', 'chain');
  const lockEv = t.of('HAZARD_LOCK_ENGAGED').at(-1);
  if (lockEv) say(`  subscribers: ${lockEv.consumedBy.join(', ')}`);
}

// ---------- 5. Security / ledger captures operations; tamper -> freeze -> recovery
{
  const sim = makeSim(); const t = new Trace(sim); t.tick(10);
  const n0 = sim.state.transactions.length;
  sim.setSpeed(2, 'operator'); sim.setWaterOverride('CONSERVE', 'operator'); sim.setZoneLock(sim.state.zones[0].id, true, 'operator'); sim.editTerrain([{ x: 10, y: 10, terrain: 'worm_zone' } as any], 'operator'); t.collect(); t.tick(3);
  const kinds = sim.state.transactions.slice(n0).map((x: any) => `${x.kind}/${x.category}`);
  say('\n## 5. Security ledger captures operational events');
  say(`  ledger grew ${n0} -> ${sim.state.transactions.length}; new record types: ${[...new Set(kinds)].join(', ')}`);
  const ops = sim.state.transactions.slice(n0).filter((x: any) => x.kind === 'OPERATION');
  say(`  OPERATION records sealed after the 4 operator commands: ${ops.length}; examples: ${ops.slice(0, 4).map((x: any) => `[${x.category}] ${x.detail}`).join(' || ')}`);
  say(`  each carries refSeq (causing event) + hash/signature: ${ops.every((x: any) => x.refSeq > 0 && !!x.blockHash && !!x.signature)}`);
  const secSubs = new Set(t.log.filter((e) => e.consumedBy.includes('security')).map((e) => e.type));
  say(`  distinct event types consumed by security: ${secSubs.size}`);
  const before = snapKeys(sim.state);
  sim.injectSecurity('tamper', 'admin'); t.collect(); t.tick(3);
  say(`  (+3 ticks) fleetSuspended=${sim.state.fleet.suspendedBySecurity}`); t.tick(12);
  const mid = snapKeys(sim.state);
  say(`  TAMPER  before ${JSON.stringify(before)}`); say(`          during ${JSON.stringify(mid)}`);
  chain(t, 'SECURITY_TAMPER_DETECTED', 'chain');
  sim.injectSecurity('restore', 'admin'); t.collect(); t.tick(5);
  say(`  escrowSolaris while untrusted: ${(sim.state.economy as any).escrowSolaris}`);
  say(`          restore ${JSON.stringify(snapKeys(sim.state))}`);
  chain(t, 'SECURITY_INTEGRITY_RESTORED', 'chain');
}

// ---------- 6. Routes react to terrain / hazards
{
  const sim = makeSim(); const t = new Trace(sim); t.tick(40);
  const u = sim.state.fleet.units.find((x: any) => x.path?.length) as any;
  const mid = u.path[Math.floor(u.path.length / 2)];
  const replansBefore = sim.state.fleet.totalReplans;
  const changed = sim.editTerrain([{ x: mid.x, y: mid.y, terrain: 'worm_zone' } as any], 'operator'); t.collect(); t.tick(3);
  say('\n## 6. Terrain edit on an in-flight route cell -> pathfinding');
  say(`  unit ${u.callsign}: ${u.path.length}-cell route; painted (${mid.x},${mid.y}) as worm_zone; cells changed=${changed}; fleet replans ${replansBefore} -> ${sim.state.fleet.totalReplans}`);
  chain(t, 'TERRAIN_MODIFIED', 'chain');
}

// ---------- 7. Drought over a realistic horizon (slow-burn scenario)
{
  const sim = makeSim(); const t = new Trace(sim); t.tick(3);
  sim.setScenario('drought', undefined, 'operator'); t.collect();
  const rows: string[] = [];
  for (let i = 0; i < 200; i++) { t.tick(); if (i % 40 === 39) { const k = snapKeys(sim.state); rows.push(`t${k.tick}: reserve ${k.reserve}% mode ${k.mode} throttle ${k.throttle} yield ${k.yield} kg/h`); } }
  say('\n## 7. Drought scenario, 200 ticks');
  for (const r of rows) say('  ' + r);
  chain(t, 'WATER_ALLOCATION_CHANGED', 'last allocation chain');
}
import fs from 'node:fs';
fs.writeFileSync(process.argv[2] ?? '/tmp/audit-trace.txt', out.join('\n') + '\n');
