import { describe, expect, it } from 'vitest';
import { EventBus } from '../shared/engine/events';
import { Simulation } from '../shared/engine/simulation';
import { summarizePath } from '../shared/engine/pathfinder';
import { effectiveGrid, fleetTick } from '../shared/engine/engines/fleetEngine';
import { gridToMap } from '../shared/engine/pathfinder';
import { FULL_AUDIT_EVERY } from '../shared/engine/engines/securityEngine';
import { auditAndScoreLedger, tamperTransactionPayload } from '../shared/engine/securityLedger';
import { Trace, makeSim, signer } from './helpers';

describe('TEST A: reducing water availability constrains spice production', () => {
  it('an emergency allocation throttles cooling and cuts live yield immediately, with attributed cause', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(3);
    const before = sim.state.spiceYieldKgHr;
    const effBefore = sim.state.economy.productionEfficiency;
    sim.setWaterOverride('EMERGENCY', 'operator');
    t.collect();

    const s = sim.state;
    expect(s.water.allocation.mode).toBe('EMERGENCY');
    expect(s.water.allocation.throttle).toBeLessThan(0.5);
    expect(s.spiceYieldKgHr).toBeLessThan(before * 0.6);
    expect(s.economy.productionEfficiency).toBeLessThan(effBefore);
    expect(s.economy.limiterLossKgHr.water).toBeGreaterThan(100);
    expect(s.zones.some((z) => z.limiters.includes('WATER'))).toBe(true);

    // Causal chain: allocation change -> spice throughput change (consumed by orchestrator)
    const alloc = t.of('WATER_ALLOCATION_CHANGED').at(-1)!;
    const thr = t.of('SPICE_THROUGHPUT_CHANGED').at(-1)!;
    expect(thr.source).toBe('spice');
    expect(thr.causedBy).toBeTruthy();
    expect([alloc.seq, ...t.ancestors(thr.seq).map((e) => e.seq)]).toContain(alloc.seq);

    // Releasing the override restores output.
    sim.setWaterOverride(null, 'operator');
    expect(sim.state.spiceYieldKgHr).toBeGreaterThan(before * 0.9);
  });

  it('a drought drives NORMAL -> CONSERVE -> EMERGENCY from reserve level alone and output follows', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(2);
    const nominalYield = sim.state.spiceYieldKgHr;
    sim.setScenario('drought');
    expect(t.until(() => sim.state.water.allocation.mode === 'CONSERVE', 120)).toBe(true);
    const conservePct = sim.state.water.reservePct;
    expect(conservePct).toBeLessThan(40);
    expect(sim.state.water.allocation.throttle).toBeLessThan(1);
    expect(t.until(() => sim.state.water.allocation.mode === 'EMERGENCY', 120)).toBe(true);
    expect(sim.state.spiceYieldKgHr).toBeLessThan(nominalYield * 0.5);
    expect(t.of('WATER_EMERGENCY').length).toBe(1);
    expect(sim.state.alerts.some((a) => a.module === 'water' && a.severity === 'CRITICAL')).toBe(true);
    // Allocation decisions are auditable.
    expect(sim.state.transactions.filter((x) => x.category === 'WATER_ALLOCATION').length).toBeGreaterThanOrEqual(2);
    expect(sim.state.audit.chainIntact).toBe(true);
  });

  it('a water emergency dispatches the tanker, and its delivery raises the reserve', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('drought');
    expect(t.until(() => t.of('WATER_RESUPPLIED').length > 0, 120)).toBe(true);
    const supplied = t.of('WATER_RESUPPLIED')[0];
    const dispatched = t.of('FLEET_DISPATCHED').find((e) => e.summary.includes('WATER_RESUPPLY'));
    expect(dispatched).toBeTruthy();
    expect(supplied.summary).toMatch(/delivered \d+ L/);
    expect(sim.state.transactions.some((x) => x.category === 'WATER_RESUPPLY')).toBe(true);
  });

  it('cooling demand falls when a zone is locked, so the water engine reallocates', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(1);
    const before = sim.state.water.allocation.coolingDemandLph;
    sim.setZoneLock('zone-gamma', true, 'operator');
    t.collect();
    expect(sim.state.water.allocation.coolingDemandLph).toBeLessThan(before);
    const demand = t.of('WATER_DEMAND_CHANGED').at(-1)!;
    expect(t.ancestors(demand.seq).some((e) => e.type === 'HAZARD_LOCK_ENGAGED')).toBe(true);
  });
});

describe('TEST B: a sandworm threat propagates through every engine', () => {
  it('worm_incursion: approach -> lock -> spice halts -> water recalculates -> fleet diverts -> ledger records -> dashboard alerts', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(4);
    sim.setScenario('worm_incursion', { incursionZoneId: 'zone-beta' });
    expect(t.until(() => sim.state.zones.find((z) => z.id === 'zone-beta')!.status === 'HAZARD_LOCK', 150)).toBe(true);

    const approach = t.first('HAZARD_WORM_APPROACH');
    const lock = t.of('HAZARD_LOCK_ENGAGED').find((e) => e.summary.includes('Cielago'))!;
    expect(approach).toBeTruthy();
    expect(approach.seq).toBeLessThan(lock.seq);

    // Hazard -> Spice
    const zone = sim.state.zones.find((z) => z.id === 'zone-beta')!;
    expect(zone.liveYieldKgHr).toBe(0);
    expect(zone.limiters).toContain('LOCK');
    expect(sim.state.harvesters.filter((h) => h.zoneId === 'zone-beta').every((h) => h.state === 'IDLE')).toBe(true);
    const status = t.of('SPICE_ZONE_STATUS_CHANGED').find((e) => e.causedBy === lock.seq)!;
    expect(status).toBeTruthy();
    expect(lock.consumedBy).toEqual(expect.arrayContaining(['spice', 'water', 'pathfinding', 'security', 'orchestrator']));

    // Hazard -> Water (demand re-evaluated as a child of the lock)
    expect(t.descendants(lock.seq).some((e) => e.type === 'WATER_DEMAND_CHANGED')).toBe(true);

    // Hazard -> Fleet: nobody is heading for the locked zone
    expect(sim.state.fleet.units.every((u) => !(u.mission?.targetId === 'zone-beta' && u.mission.phase === 'OUTBOUND'))).toBe(true);

    // Hazard -> Security: lock sealed, referencing the lock event
    const rec = sim.state.transactions.find((x) => x.category === 'HAZARD_LOCK' && x.refSeq === lock.seq);
    expect(rec).toBeTruthy();
    expect(rec!.kind).toBe('OPERATION');
    expect(sim.state.audit.chainIntact).toBe(true);

    // Hazard -> Dashboard
    const alert = sim.state.alerts.find((a) => a.key === 'lock-zone-beta');
    expect(alert?.severity).toBe('CRITICAL');
    expect(alert?.eventSeq).toBe(lock.seq);
    expect(sim.state.metrics.unacknowledgedCritical).toBeGreaterThan(0);
  });

  it('a unit already outbound to a zone is aborted when that zone locks', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(1);
    // Wait for any hauler to be en route to a specific zone.
    expect(t.until(() => sim.state.fleet.units.some((u) => u.state === 'ENROUTE' && u.mission?.kind === 'SPICE_HAUL'), 60)).toBe(true);
    const unit = sim.state.fleet.units.find((u) => u.state === 'ENROUTE' && u.mission?.kind === 'SPICE_HAUL')!;
    sim.setZoneLock(unit.mission!.targetId, true, 'operator');
    t.collect();
    const after = sim.state.fleet.units.find((u) => u.id === unit.id)!;
    expect(after.mission?.phase).toBe('ABORTED');
    expect(after.state).toBe('RETURNING');
    expect(t.of('FLEET_MISSION_ABORTED').some((e) => e.summary.includes('hazard-locked'))).toBe(true);
    expect(sim.state.alerts.some((a) => a.module === 'pathfinding')).toBe(true);
  });

  it('a thumper decoy lures the worm away and the lock is released with hysteresis', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('worm_incursion');
    expect(t.until(() => sim.state.hazard.locks.length > 0, 150)).toBe(true);
    sim.setScenario('nominal'); // drop the forced target, keep the worm where it is
    sim.setThumper(true, { x: 90, y: 90 }, 'operator');
    expect(t.until(() => sim.state.hazard.locks.length === 0, 200)).toBe(true);
    expect(t.of('HAZARD_LOCK_RELEASED').length).toBeGreaterThan(0);
    expect(sim.state.zones.every((z) => z.status === 'ACTIVE')).toBe(true);
    expect(sim.state.harvesters.some((h) => h.state === 'HARVESTING')).toBe(true);
  });

  it('operator hazard lock is sticky (not auto-released) until the operator releases it', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setZoneLock('zone-alpha', true, 'operator');
    t.tick(15);
    expect(sim.state.zones.find((z) => z.id === 'zone-alpha')!.status).toBe('HAZARD_LOCK');
    sim.setZoneLock('zone-alpha', false, 'operator');
    expect(sim.state.zones.find((z) => z.id === 'zone-alpha')!.status).toBe('ACTIVE');
  });
});

describe('TEST C: terrain/hazard changes make A* recalculate in-flight routes', () => {
  it('editing terrain on a unit\'s path triggers a reroute that is cheaper than the stale path', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    expect(t.until(() => sim.state.fleet.units.some((u) => u.state === 'ENROUTE' && u.path.length > 6), 60)).toBe(true);
    const unit = sim.state.fleet.units.find((u) => u.state === 'ENROUTE' && u.path.length > 6)!;
    const oldPath = [unit.pos, ...unit.path];
    const mid = unit.path[Math.floor(unit.path.length / 2)];
    const cells = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) cells.push({ x: mid.x + dx, y: mid.y + dy, terrain: 'worm_zone' as const });
    const goal = unit.mission!.target;
    const cleaned = cells.filter((c) => !(c.x === goal.x && c.y === goal.y) && !(c.x === unit.pos.x && c.y === unit.pos.y) && c.x >= 0 && c.y >= 0 && c.x < 28 && c.y < 18);
    const replansBefore = sim.state.fleet.totalReplans;
    sim.editTerrain(cleaned, 'operator');
    t.collect();

    const updated = sim.state.fleet.units.find((u) => u.id === unit.id)!;
    expect(sim.state.fleet.totalReplans).toBeGreaterThan(replansBefore);
    expect(t.of('FLEET_ROUTE_UPDATED').length).toBeGreaterThan(0);
    expect(t.of('TERRAIN_MODIFIED').length).toBe(1);
    const grid = effectiveGrid(sim.state);
    const staleRisk = summarizePath(grid, oldPath, sim.state.cellRisk).cumulativeWormRisk;
    const newRisk = summarizePath(grid, [updated.pos, ...updated.path], sim.state.cellRisk).cumulativeWormRisk;
    expect(newRisk).toBeLessThan(staleRisk);
    expect(updated.replans).toBeGreaterThan(unit.replans);
    // Route changes are recorded when significant.
    expect(sim.state.transactions.some((x) => x.category === 'TERRAIN_EDIT')).toBe(true);
  });

  it('worm movement changes the per-cell risk field published to pathfinding', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(1);
    const peak0 = Math.max(...sim.state.cellRisk);
    expect(peak0).toBeGreaterThan(0);
    const snap0 = sim.state.cellRisk.join();
    t.tick(10);
    expect(sim.state.cellRisk.join()).not.toBe(snap0);
    expect(t.of('HAZARD_FIELD_UPDATED').length).toBeGreaterThan(0);
    expect(t.of('HAZARD_FIELD_UPDATED')[0].consumedBy).toContain('pathfinding');
  });

  it('a coriolis storm adds live storm cells that routing treats as terrain', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('coriolis_storm');
    t.tick(2);
    expect(sim.state.stormCells.length).toBeGreaterThan(5);
    expect(effectiveGrid(sim.state).flat().filter((c) => c === 'coriolis_storm').length).toBeGreaterThan(5);
    sim.setScenario('nominal');
    t.tick(1);
    expect(sim.state.stormCells.length).toBe(0);
  });

  it('operator recall aborts a mission and the unit returns home; hold/release works', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    expect(t.until(() => sim.state.fleet.units.some((u) => u.state === 'ENROUTE'), 60)).toBe(true);
    const u = sim.state.fleet.units.find((x) => x.state === 'ENROUTE')!;
    expect(sim.commandUnit(u.id, 'RECALL', 'operator')).toBe(true);
    expect(sim.state.fleet.units.find((x) => x.id === u.id)!.state).toBe('RETURNING');
    expect(t.until(() => sim.state.fleet.units.find((x) => x.id === u.id)!.state === 'IDLE', 60)).toBe(true);
    expect(sim.commandUnit('nope', 'HOLD', 'operator')).toBe(false);
  });
});

describe('TEST D: transactions are sealed by Security and verified', () => {
  it('a physical spice delivery settles, books revenue and is a scored, signed TRADE block', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    const reserve0 = sim.state.spiceReserveKg;
    expect(t.until(() => t.of('SPICE_DELIVERY_SETTLED').length > 0, 120)).toBe(true);
    const settled = t.of('SPICE_DELIVERY_SETTLED')[0];
    const delivered = t.of('FLEET_DELIVERED')[0];
    expect(settled.causedBy).toBe(delivered.seq);
    expect(delivered.consumedBy).toEqual(expect.arrayContaining(['spice', 'water']));
    expect(settled.consumedBy).toContain('security');

    const tx = sim.state.transactions.find((x) => x.category === 'SPICE_DELIVERY' && x.refSeq === settled.seq)!;
    expect(tx).toBeTruthy();
    expect(tx.kind).toBe('TRADE');
    expect(tx.destinationGuild).toBe('ARRAKEEN-VAULT');
    expect(tx.authorizedRoute).toBe(true);
    expect(tx.status).toBe('VERIFIED');
    expect(tx.signature).toHaveLength(32);
    expect(signer.verify(tx.blockHash, tx.sourceSietch, tx.signature)).toBe(true);
    expect(sim.state.spiceReserveKg).toBeCloseTo(reserve0 + sim.state.economy.deliveredKgTotal, 1);
    expect(sim.state.economy.revenueSolarisTotal).toBeGreaterThan(0);
    expect(sim.state.audit.chainIntact).toBe(true);
  });

  it('legitimate deliveries are never flagged as anomalies over a long run', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(150);
    const trades = sim.state.transactions.filter((x) => x.category === 'SPICE_DELIVERY');
    expect(trades.length).toBeGreaterThan(8);
    expect(trades.filter((x) => x.status !== 'VERIFIED')).toHaveLength(0);
    expect(sim.state.audit.chainIntact).toBe(true);
  });

  it('red-team tamper is detected, freezes fleet dispatch, alerts, and restore recovers', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(10);
    expect(sim.injectSecurity('tamper', 'admin')).toBe(true);
    t.collect();
    expect(sim.state.audit.chainIntact).toBe(false);
    expect(sim.state.transactions.some((x) => x.status === 'TAMPERED')).toBe(true);
    expect(t.of('SECURITY_TAMPER_DETECTED').length).toBe(1);
    expect(sim.state.fleet.suspendedBySecurity).toBe(true);
    expect(sim.state.alerts.find((a) => a.key === 'ledger-tamper')?.severity).toBe('CRITICAL');
    expect(sim.state.metrics.engineHealth.find((e) => e.engine === 'security')?.status).toBe('CRITICAL');

    // No new missions are dispatched while the books cannot be trusted.
    const dispatchedBefore = t.of('FLEET_DISPATCHED').length;
    t.tick(12);
    expect(t.of('FLEET_DISPATCHED').length).toBe(dispatchedBefore);

    expect(sim.injectSecurity('restore', 'admin')).toBe(true);
    t.collect();
    expect(sim.state.audit.chainIntact).toBe(true);
    expect(sim.state.fleet.suspendedBySecurity).toBe(false);
    expect(t.of('SECURITY_INTEGRITY_RESTORED').length).toBe(1);
    t.tick(15);
    expect(t.of('FLEET_DISPATCHED').length).toBeGreaterThan(dispatchedBefore);
  });

  it('siphon injection and the siphon_attack scenario raise anomaly events and alerts', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.injectSecurity('siphon', 'admin');
    t.collect();
    expect(t.of('SECURITY_ANOMALY_FLAGGED').length).toBe(1);
    expect(sim.state.audit.flaggedCount).toBeGreaterThanOrEqual(2);
    sim.setScenario('siphon_attack');
    t.tick(14);
    expect(t.of('SECURITY_ANOMALY_FLAGGED').length).toBeGreaterThanOrEqual(3);
    expect(sim.state.alerts.some((a) => a.module === 'security' && a.severity === 'WARNING')).toBe(true);
    expect(sim.state.audit.chainIntact).toBe(true); // anomalies are not tampering
  });
});

describe('TEST E: a major event reaches every engine and the dashboard', () => {
  it('SCENARIO_CHANGED is consumed by all six subscribers and the dashboard reflects it', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(3);
    const yield0 = sim.state.spiceYieldKgHr;
    sim.setScenario('coriolis_storm', { stormIntensity: 0.5 });
    t.collect();
    const ev = t.of('SCENARIO_CHANGED')[0];
    expect(ev.consumedBy.sort()).toEqual(['orchestrator', 'pathfinding', 'sandworm', 'security', 'spice', 'water'].sort());
    expect(sim.state.alerts.some((a) => a.key === 'scenario' && a.severity === 'WARNING')).toBe(true);
    expect(sim.state.spiceYieldKgHr).toBeLessThan(yield0);
    expect(sim.state.optimizationEffective.stormDrag).toBe(0.5);
    expect(sim.state.optimizationEffective.maxRiskCeiling).toBeLessThan(sim.state.optimizationConfig.maxRiskCeiling);
    // The operator's own configuration is not clobbered by the storm (previous defect).
    expect(sim.state.optimizationConfig.maxRiskCeiling).toBe(68);
    expect(sim.state.optimizationConfig.stormDrag).toBe(0.04);
    expect(sim.state.metrics.systemHealthPct).toBeLessThan(100);
    expect(sim.state.events.some((e) => e.type === 'SCENARIO_CHANGED')).toBe(true);
    expect(sim.state.transactions.some((x) => x.category === 'SCENARIO')).toBe(true);
  });

  it('configured storm intensity actually changes output (previous defect: hard-coded drag)', () => {
    const run = (intensity: number) => {
      const sim = makeSim();
      sim.setScenario('coriolis_storm', { stormIntensity: intensity });
      return sim.state.economy.limiterLossKgHr.storm;
    };
    expect(run(0.5)).toBeGreaterThan(run(0.1) * 2);
  });

  it('every dashboard number is derived from live state (no static values)', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(5);
    const m1 = JSON.stringify([sim.state.metrics.systemHealthPct, sim.state.telemetryHistory.length]);
    sim.setScenario('drought');
    t.tick(40);
    const m2 = JSON.stringify([sim.state.metrics.systemHealthPct, sim.state.telemetryHistory.length]);
    expect(m1).not.toBe(m2);
    expect(sim.state.metrics.engineHealth).toHaveLength(5);
    expect(sim.state.bus.published).toBeGreaterThan(50);
    for (const e of ['spice', 'sandworm', 'water', 'security', 'pathfinding'] as const) {
      expect(sim.state.bus.perEngine[e].published).toBeGreaterThan(0);
      expect(sim.state.bus.perEngine[e].consumed).toBeGreaterThan(0);
    }
  });

  it('alerts can be acknowledged individually and in bulk, and deduplicate by key', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('worm_incursion');
    t.until(() => sim.state.alerts.some((a) => a.severity === 'CRITICAL'), 150);
    const open = sim.state.alerts.filter((a) => !a.acknowledged);
    expect(open.length).toBeGreaterThan(0);
    expect(new Set(sim.state.alerts.map((a) => a.key + a.acknowledged)).size).toBe(sim.state.alerts.length);
    expect(sim.acknowledgeAlert(open[0].id, 'operator')).toBe(true);
    expect(sim.state.alerts.find((a) => a.id === open[0].id)!.acknowledged).toBe(true);
    expect(sim.acknowledgeAlert('nope', 'operator')).toBe(false);
    sim.acknowledgeAll('operator');
    expect(sim.state.alerts.every((a) => a.acknowledged)).toBe(true);
    expect(sim.state.metrics.unacknowledgedCritical).toBe(0);
  });
});

describe('TEST F: clock controls', () => {
  it('pause/resume flags, speed -> tick interval, and single-step', () => {
    const sim = makeSim();
    expect(sim.state.running).toBe(false);
    sim.setRunning(true);
    expect(sim.state.running).toBe(true);
    sim.setRunning(false);
    expect(sim.state.running).toBe(false);
    const base = sim.state.clock.baseIntervalMs;
    for (const sp of [1, 2, 4] as const) {
      sim.setSpeed(sp);
      expect(sim.state.speedMultiplier).toBe(sp);
      expect(sim.state.clock.tickIntervalMs).toBe(Math.round(base / sp));
    }
    expect(() => sim.setSpeed(3 as never)).toThrow();
    const c0 = sim.state.cycle;
    sim.stepOnce();
    expect(sim.state.cycle).toBe(c0 + 1);
    expect(sim.state.clock.tick).toBe(1);
  });

  it('reset restores the seeded baseline exactly, paused at tick 0, discarding all runtime state', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    const pristine = makeSim();
    sim.setRunning(true);
    sim.setSpeed(4);
    sim.setScenario('worm_incursion');
    sim.setThumper(true, { x: 80, y: 20 });
    sim.setZoneLock('zone-alpha', true);
    t.tick(40);
    sim.injectSecurity('tamper', 'admin');
    sim.reset('operator');

    const s = sim.state;
    expect(s.running).toBe(false);
    expect(s.speedMultiplier).toBe(1);
    expect(s.clock.tick).toBe(0);
    expect(s.scenario).toBe('nominal');
    expect(s.hazard.locks).toHaveLength(0);
    expect(s.alerts).toHaveLength(0);
    expect(s.fleet.suspendedBySecurity).toBe(false);
    expect(s.audit.chainIntact).toBe(true);
    for (const k of ['zones', 'harvesters', 'water', 'terrain', 'fleet', 'transactions', 'economy', 'sandworm', 'spiceReserveKg', 'cycle'] as const) {
      expect(JSON.stringify(s[k])).toBe(JSON.stringify(pristine.state[k]));
    }
    // Event ids restart and the sim is fully usable afterwards.
    t.collect();
    sim.tick();
    expect(sim.state.clock.tick).toBe(1);
  });
});

describe('Architecture guarantees', () => {
  it('engines cannot write another engine\'s state slice', () => {
    const sim = makeSim();
    expect(() => sim.ctx.commit('water', 'zones', [])).toThrow(/Ownership violation/);
    expect(() => sim.ctx.commit('pathfinding', 'transactions', [])).toThrow(/Ownership violation/);
    expect(() => sim.ctx.commit('spice', 'water', sim.state.water)).toThrow(/Ownership violation/);
    expect(() => sim.ctx.commit('water', 'water', sim.state.water)).not.toThrow();
  });

  it('the bus rejects malformed payloads and blocks causal loops', () => {
    const bus = new EventBus<{ n: number }>();
    bus.strict = true;
    expect(() => bus.publish('FLEET_UNIT_HELD', 'pathfinding', { unitId: 'x' } as never)).toThrow(/missing field/);
    expect(() => bus.publish('WATER_EMERGENCY', 'water', { reservePct: 'high', daysRemaining: 1 } as never)).toThrow(/must be number/);

    const loopy = new EventBus<{ n: number }>();
    loopy.strict = true;
    loopy.subscribe('WATER_EMERGENCY', 'water', (ev) => {
      loopy.publish('WATER_RECOVERED', 'water', { reservePct: 1 });
      void ev;
    });
    loopy.subscribe('WATER_RECOVERED', 'spice', () => {
      loopy.publish('WATER_EMERGENCY', 'water', { reservePct: 1, daysRemaining: 1 });
    });
    loopy.publish('WATER_EMERGENCY', 'water', { reservePct: 1, daysRemaining: 1 });
    expect(() => loopy.drain({ n: 0 })).toThrow(/loop blocked/);

    const soft = new EventBus<{ n: number }>();
    soft.subscribe('WATER_EMERGENCY', 'water', () => soft.publish('WATER_RECOVERED', 'water', { reservePct: 1 }));
    soft.subscribe('WATER_RECOVERED', 'spice', () => soft.publish('WATER_EMERGENCY', 'water', { reservePct: 1, daysRemaining: 1 }));
    soft.publish('WATER_EMERGENCY', 'water', { reservePct: 1, daysRemaining: 1 });
    soft.drain({ n: 0 });
    expect(soft.stats.loopGuardDrops).toBe(1);
  });

  it('events are delivered in FIFO order with monotonic sequence numbers and parents precede children', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('worm_incursion');
    t.tick(60);
    const seqs = t.log.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(new Set(seqs).size).toBe(seqs.length);
    for (const e of t.log) if (e.causedBy != null) expect(e.causedBy).toBeLessThan(e.seq);
    expect(Math.max(...t.log.map((e) => e.depth))).toBeGreaterThanOrEqual(2);
    expect(sim.state.bus.loopGuardDrops).toBe(0);
    expect(sim.state.bus.rejected).toBe(0);
  });

  it('is deterministic: identical command sequences give byte-identical state', () => {
    const run = () => {
      const sim = makeSim();
      sim.setRunning(true);
      for (let i = 0; i < 20; i++) sim.tick();
      sim.setScenario('worm_incursion');
      for (let i = 0; i < 40; i++) sim.tick();
      sim.setWaterOverride('CONSERVE');
      for (let i = 0; i < 10; i++) sim.tick();
      return JSON.stringify(sim.snapshot());
    };
    expect(run()).toBe(run());
  });

  it('survives a JSON persistence round-trip and then evolves identically', () => {
    const a = makeSim();
    a.setRunning(true);
    for (let i = 0; i < 35; i++) a.tick();
    const copy = JSON.parse(JSON.stringify(a.state));
    const b = new Simulation({ signer, strict: true, restore: copy });
    expect(b.state.audit.chainIntact).toBe(true);
    for (let i = 0; i < 30; i++) {
      a.tick();
      b.tick();
    }
    for (const k of ['zones', 'water', 'fleet', 'spiceReserveKg', 'cellRisk', 'sandworm', 'economy'] as const) {
      expect(JSON.stringify(b.state[k])).toBe(JSON.stringify(a.state[k]));
    }
    expect(b.state.transactions.map((x) => x.blockHash)).toEqual(a.state.transactions.map((x) => x.blockHash));
  });

  it('a ledger altered on disk is detected on load, not silently trusted', () => {
    const a = makeSim();
    for (let i = 0; i < 25; i++) a.tick();
    const copy = JSON.parse(JSON.stringify(a.state));
    copy.transactions[2].quantityKg += 777;
    const b = new Simulation({ signer, strict: false, restore: copy });
    expect(b.state.audit.chainIntact).toBe(false);
    expect(b.state.alerts.some((x) => x.key === 'ledger-tamper')).toBe(true);
  });

  it('a long mixed-scenario soak run stays consistent (no loops, bounded growth, valid ledger)', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    for (const sc of ['nominal', 'coriolis_storm', 'harvester_fault', 'worm_incursion', 'nominal', 'drought', 'nominal', 'siphon_attack', 'nominal'] as const) {
      sim.setScenario(sc);
      t.tick(35);
    }
    const s = sim.state;
    expect(s.audit.chainIntact).toBe(true);
    expect(s.bus.loopGuardDrops).toBe(0);
    expect(s.bus.rejected).toBe(0);
    expect(s.events.length).toBeLessThanOrEqual(120);
    expect(s.alerts.length).toBeLessThanOrEqual(40);
    expect(s.telemetryHistory.length).toBeLessThanOrEqual(60);
    expect(s.zones.every((z) => z.stockKg >= 0 && z.stockKg <= 1200)).toBe(true);
    expect(s.water.reservoirs.every((r) => r.currentL >= 0 && r.currentL <= r.capacityL)).toBe(true);
    expect(s.fleet.units.every((u) => u.integrityPct >= 0 && u.integrityPct <= 100)).toBe(true);
    expect(Number.isFinite(s.metrics.systemHealthPct)).toBe(true);
    // Mass balance of spice: field buffers + cargo in transit + delivered == initial buffers + extracted.
    const extracted = s.zones.reduce((n, z) => n + z.extractedTotalKg, 0);
    const buffers = s.zones.reduce((n, z) => n + z.stockKg, 0);
    const carrying = s.fleet.units.reduce((n, u) => n + u.cargoKg, 0);
    expect(buffers + carrying + s.economy.deliveredKgTotal).toBeLessThanOrEqual(690 + extracted + 1);
  });
});

describe('Incremental ledger audit', () => {
  it('agrees with a full audit after a long run (counts, statuses, head)', () => {
    const sim = makeSim();
    sim.setScenario('siphon_attack');
    const t = new Trace(sim);
    t.tick(130);
    const live = sim.state;
    const full = auditAndScoreLedger(live.transactions, signer, live.audit.lastAuditTimestamp, live.ledgerAnchor);
    expect(live.audit.totalTransactions).toBe(live.transactions.length);
    expect(live.audit.tamperedCount).toBe(full.audit.tamperedCount);
    expect(live.audit.chainIntact).toBe(full.audit.chainIntact);
    expect(live.audit.headHash).toBe(full.audit.headHash);
    // Block statuses can only differ where the volume baseline shifted; flagged siphons must agree.
    const siphons = live.transactions.filter((x) => x.category === 'SCENARIO_SIPHON');
    expect(siphons.length).toBeGreaterThan(10);
    expect(siphons.every((x) => x.status === 'FLAGGED')).toBe(true);
    expect(full.transactions.filter((x) => x.category === 'SCENARIO_SIPHON').every((x) => x.status === 'FLAGGED')).toBe(true);
  });

  it('an out-of-band edit to an old block is still caught within the full-audit window', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(10);
    // Simulate storage-level tampering that bypasses every engine API.
    sim.ctx.commit('security', 'transactions', tamperTransactionPayload(sim.state.transactions, 4, 99999));
    expect(sim.state.audit.chainIntact).toBe(true); // not yet noticed...
    t.tick(FULL_AUDIT_EVERY + 1);
    expect(sim.state.audit.chainIntact).toBe(false); // ...but never missed
    expect(sim.state.audit.brokenAtIndex).toBe(4);
    expect(t.of('SECURITY_TAMPER_DETECTED').length).toBe(1);
    expect(sim.state.fleet.suspendedBySecurity).toBe(true);
  });

  it('tick cost does not grow with ledger length', () => {
    const sim = makeSim();
    const bench = (n: number) => { const t0 = performance.now(); for (let i = 0; i < n; i++) sim.tick(); return (performance.now() - t0) / n; };
    bench(300);
    const early = bench(150);
    const lenEarly = sim.state.transactions.length;
    bench(900);
    const late = bench(150);
    expect(sim.state.transactions.length).toBeGreaterThan(lenEarly * 3);
    expect(late).toBeLessThan(Math.max(early * 4, 25));
  });
});

describe('Phase-1 connections: Security→Spice, Water→Sandworm, Spice→Routes', () => {
  it('Security→Spice: while the ledger is untrusted, deliveries still land in the vault but revenue is escrowed, then released on restore', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    // Tamper while a hauler is carrying cargo home so a delivery lands during the hold.
    expect(t.until(() => sim.state.fleet.units.some((u) => u.state === 'RETURNING' && u.cargoKg > 0), 120)).toBe(true);
    const revenueBefore = sim.state.economy.revenueSolarisTotal;
    const reserveBefore = sim.state.spiceReserveKg;
    sim.injectSecurity('tamper', 'admin');
    t.collect();
    expect(sim.state.economy.settlementHold).toBe(true);
    expect(t.of('SECURITY_TAMPER_DETECTED')[0].consumedBy).toEqual(expect.arrayContaining(['spice', 'pathfinding', 'orchestrator']));

    expect(t.until(() => t.of('SPICE_DELIVERY_SETTLED').some((e) => e.summary.includes('ESCROW')), 60)).toBe(true);
    const held = sim.state.economy;
    expect(sim.state.spiceReserveKg).toBeGreaterThan(reserveBefore);       // physical spice counted
    expect(held.revenueSolarisTotal).toBe(revenueBefore);                   // money not booked
    expect(held.escrowSolaris).toBeGreaterThan(0);
    // The delivery is still sealed as a (verified-signature) TRADE block in the ledger.
    expect(sim.state.transactions.some((x) => x.category === 'SPICE_DELIVERY' && x.kind === 'TRADE')).toBe(true);

    const escrow = held.escrowSolaris;
    expect(sim.injectSecurity('restore', 'admin')).toBe(true);
    const after = sim.state.economy;
    expect(after.settlementHold).toBe(false);
    expect(after.escrowSolaris).toBe(0);
    expect(after.revenueSolarisTotal).toBe(revenueBefore + escrow);
  });

  it('Water→Sandworm: throttled cooling lowers crawler seismic signature and the threat index, via a bus event the hazard engine consumes', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    t.tick(4);
    const vib = () => sim.state.harvesters.filter((h) => h.state === 'HARVESTING').reduce((n, h) => n + h.vibrationDb, 0);
    const vib0 = vib();
    const threat0 = sim.state.sandworm.threatIndex;
    sim.setWaterOverride('EMERGENCY', 'operator'); // no tick in between: the effect must be event-driven
    t.collect();
    expect(vib()).toBeLessThan(vib0 * 0.9);
    expect(sim.state.sandworm.threatIndex).toBeLessThan(threat0);
    expect(t.of('WATER_SCARCITY_CONSTRAINT').at(-1)!.consumedBy).toEqual(expect.arrayContaining(['spice', 'sandworm']));
    sim.setWaterOverride(null, 'operator');
    expect(vib()).toBeGreaterThan(vib0 * 0.95);
  });

  it('Security freeze stops spice hauling but never the life-critical water tanker', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setScenario('drought');
    t.tick(3);
    sim.injectSecurity('tamper', 'admin');
    const haulerDispatchesBefore = t.of('FLEET_DISPATCHED').filter((e) => e.summary.includes('SPICE_HAUL')).length;
    expect(t.until(() => t.of('FLEET_DISPATCHED').some((e) => e.summary.includes('WATER_RESUPPLY') && e.tick >= 3), 120)).toBe(true);
    expect(sim.state.fleet.suspendedBySecurity).toBe(true);
    expect(t.of('FLEET_DISPATCHED').filter((e) => e.summary.includes('SPICE_HAUL')).length).toBe(haulerDispatchesBefore);
    expect(sim.dispatchUnit('fleet-h1', 'zone-alpha', 'operator')).toMatch(/frozen/);
  });

  it('Spice→Routes/Sandworm: a reopened zone triggers dispatch within the same event cascade and refreshes the seismic picture', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    sim.setFleetPrefs({ autoDispatch: false });
    t.tick(30); // buffers fill while every hauler stays idle
    expect(sim.state.fleet.units.filter((u) => u.kind === 'HAULER').every((u) => u.state === 'IDLE')).toBe(true);
    sim.setZoneLock('zone-gamma', true);
    sim.setFleetPrefs({ autoDispatch: true });
    t.collect();
    const dispatchedBefore = t.of('FLEET_DISPATCHED').length;
    sim.setZoneLock('zone-gamma', false);
    t.collect();
    const status = t.of('SPICE_ZONE_STATUS_CHANGED').at(-1)!;
    expect(status.consumedBy).toEqual(expect.arrayContaining(['pathfinding', 'sandworm']));
    const newDispatches = t.of('FLEET_DISPATCHED').slice(dispatchedBefore);
    expect(newDispatches.length).toBeGreaterThan(0);
    expect(t.ancestors(newDispatches[0].seq).some((e) => e.seq === status.seq)).toBe(true);
  });

  it('Dashboard: a resumed unit closes its own "holding" alert', () => {
    const sim = makeSim();
    sim.bus.publish('FLEET_UNIT_HELD', 'pathfinding', { unitId: 'fleet-h1', callsign: 'CARRYALL-01', reason: 'test hold' });
    sim.bus.drain(sim.ctx);
    expect(sim.state.alerts.find((a) => a.key === 'held-fleet-h1')?.severity).toBe('WARNING');
    sim.bus.publish('FLEET_UNIT_RESUMED', 'pathfinding', { unitId: 'fleet-h1', callsign: 'CARRYALL-01' });
    sim.bus.drain(sim.ctx);
    expect(sim.state.alerts.find((a) => a.key === 'held-fleet-h1')?.severity).toBe('INFO');
  });
});

describe('Hold / resume / abort / damage lifecycle (reachable via operator-painted worm sign)', () => {
  const wall = (x: number) => Array.from({ length: 18 }, (_, y) => ({ x, y, terrain: 'worm_zone' as const }));
  /** Waits for a hauler on the depot side of x=9 that is heading to a zone east of it. */
  function eastboundUnit(sim: ReturnType<typeof makeSim>, t: Trace) {
    expect(t.until(() => sim.state.fleet.units.some((u) => u.state === 'ENROUTE' && u.mission?.kind === 'SPICE_HAUL' && u.pos.x < 8 && u.mission.target.x > 11), 200)).toBe(true);
    return sim.state.fleet.units.find((u) => u.state === 'ENROUTE' && u.mission?.kind === 'SPICE_HAUL' && u.pos.x < 8 && u.mission.target.x > 11)!;
  }

  it('a barrier of worm sign leaves no safe route: the unit holds, alerts, stays put, then resumes when the barrier is cleared', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    const u = eastboundUnit(sim, t);
    sim.editTerrain(wall(9), 'operator');
    t.collect();
    const held = sim.state.fleet.units.find((x) => x.id === u.id)!;
    expect(held.state).toBe('HELD');
    expect(held.holdReason).toMatch(/cell risk/);
    expect(t.of('FLEET_UNIT_HELD').some((e) => e.summary.includes(u.callsign))).toBe(true);
    expect(sim.state.alerts.find((a) => a.key === `held-${u.id}`)?.severity).toBe('WARNING');
    expect(sim.state.transactions.some((x) => x.category === 'ROUTE_DECISION' && x.detail.includes('held'))).toBe(true);
    const pos = held.pos;
    t.tick(3);
    expect(sim.state.fleet.units.find((x) => x.id === u.id)!.pos).toEqual(pos);
    // No new hauler is sent through the barrier either.
    expect(sim.state.fleet.units.filter((x) => x.kind === 'HAULER' && x.state === 'ENROUTE' && x.mission && x.mission.target.x > 10 && x.pos.x < 9 && x.id !== u.id)).toHaveLength(0);

    sim.resetTerrain('operator');
    t.collect();
    expect(t.of('FLEET_UNIT_RESUMED').some((e) => e.summary.includes(u.callsign))).toBe(true);
    expect(sim.state.fleet.units.find((x) => x.id === u.id)!.state).toBe('ENROUTE');
    expect(sim.state.alerts.find((a) => a.key === `held-${u.id}`)?.severity).toBe('INFO');
  });

  it('a hold that never clears is aborted after the limit and the unit returns home with its mission recorded', () => {
    const sim = makeSim();
    const t = new Trace(sim);
    const u = eastboundUnit(sim, t);
    sim.editTerrain(wall(9), 'operator');
    expect(t.until(() => t.of('FLEET_MISSION_ABORTED').some((e) => e.summary.includes(u.callsign)), 20)).toBe(true);
    const ab = t.of('FLEET_MISSION_ABORTED').find((e) => e.summary.includes(u.callsign))!;
    expect(ab.summary).toMatch(/No safe route/);
    expect(sim.state.fleet.abortedMissions).toBeGreaterThan(0);
    expect(t.until(() => sim.state.fleet.units.find((x) => x.id === u.id)!.state === 'IDLE', 40)).toBe(true);
    expect(sim.state.fleet.units.find((x) => x.id === u.id)!.pos).toEqual(sim.state.fleet.units.find((x) => x.id === u.id)!.home);
    expect(sim.state.audit.chainIntact).toBe(true);
  });

  it('risk-aware routing refuses to drive into a worm; a risk-blind "shortest" policy does, and the unit is damaged [white-box placement of the worm]', () => {
    const place = (reckless: boolean) => {
      const sim = makeSim();
      const t = new Trace(sim);
      eastboundUnit(sim, t);
      if (reckless) sim.setFleetPrefs({ routeAlgorithm: 'shortest' });
      const u = sim.state.fleet.units.find((x) => x.state === 'ENROUTE' && x.path.length >= 5)!;
      // Agitated worms on the unit's cell and on the cell it will reach this tick.
      // Probe a deterministic clone to learn where this unit lands after one fleet stage.
      const probe = new Simulation({ signer, strict: true, restore: JSON.parse(JSON.stringify(sim.state)) });
      fleetTick(probe.ctx);
      const land = probe.state.fleet.units.find((x) => x.id === u.id)!.pos;
      const here = gridToMap(u.pos), there = gridToMap(land);
      const sw = sim.state.sandworm;
      sim.ctx.commit('sandworm', 'sandworm', { ...sw, worms: sw.worms.map((w, i) => ({ ...w, x: i === 0 ? here.x : there.x, y: i === 0 ? here.y : there.y, agitation: 99 })) });
      fleetTick(sim.ctx);
      sim.bus.drain(sim.ctx);
      t.collect();
      return { sim, t, u, after: sim.state.fleet.units.find((x) => x.id === u.id)! };
    };
    const careful = place(false);
    expect(careful.after.integrityPct).toBe(100); // held or rerouted, never driven through the field

    const reckless = place(true);
    expect(reckless.after.integrityPct).toBeLessThan(80);
    expect(reckless.t.of('FLEET_UNIT_DAMAGED').some((e) => e.summary.includes(reckless.u.callsign))).toBe(true);
    expect(reckless.sim.state.alerts.some((a) => a.key === `dmg-${reckless.u.id}`)).toBe(true);
  });
});
