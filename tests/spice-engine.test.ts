/**
 * Spice engine behaviour that the broader suites only exercised indirectly: each limiter, autopilot discipline, recall and lock
 * handling, rebalance rules, and price response. Added after mutation testing showed these were not pinned. All values are the
 * fictional, SIMULATED spice economy.
 */
import { describe, expect, it } from 'vitest';
import { createHmacSigner } from '../shared/engine/crypto';
import { computeProduction } from '../shared/engine/engines/spiceEngine';
import { Simulation } from '../shared/engine/simulation';
import type { SimulationState } from '../shared/engine/types';

const signer = createHmacSigner('spice-engine-secret-0123456789');
const mk = () => { const s = new Simulation({ signer, strict: true }); for (let i = 0; i < 6; i++) s.tick(); return s; };
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const live = (st: SimulationState) => sum(computeProduction(st).map((p) => p.zone.liveYieldKgHr));

describe('production limiters', () => {
  it('hazard exposure scales a zone down and is attributed to HAZARD', () => {
    const st = structuredClone(mk().state);
    const z = st.zones.find((q) => q.status === 'ACTIVE')!;
    const base = computeProduction(st).find((p) => p.zone.id === z.id)!;
    st.hazard.zoneExposure = [{ zoneId: z.id, band: 'DANGER', nearestWormId: null, distance: 5, efficiencyFactor: 0.5 } as never];
    const hit = computeProduction(st).find((p) => p.zone.id === z.id)!;
    expect(hit.zone.liveYieldKgHr).toBeCloseTo(base.zone.liveYieldKgHr * 0.5, 0);
    expect(hit.loss.hazard).toBeGreaterThan(0);
    expect(hit.zone.limiters).toContain('HAZARD');
  });
  it('a faulted crawler lowers output and is attributed to FAULT', () => {
    const st = structuredClone(mk().state);
    const z = st.zones.find((q) => q.status === 'ACTIVE' && q.currentHarvesters > 0)!;
    const before = computeProduction(st).find((p) => p.zone.id === z.id)!;
    const h = st.harvesters.find((q) => q.zoneId === z.id)!;
    h.state = 'FAULT';
    const after = computeProduction(st).find((p) => p.zone.id === z.id)!;
    expect(after.zone.liveYieldKgHr).toBeLessThan(before.zone.liveYieldKgHr);
    expect(after.loss.fault).toBeGreaterThan(0);
    expect(after.zone.limiters).toContain('FAULT');
  });
  it('the water throttle scales total output', () => {
    const st = structuredClone(mk().state);
    const full = live(st);
    st.water.allocation.throttle = 0.5;
    expect(live(st)).toBeCloseTo(full * 0.5, 0);
  });
});

describe('autopilot discipline', () => {
  function degrade(sim: Simulation) {
    // pile every crawler into the first zone so the optimiser sees a large gain
    const z = sim.state.zones.map((q, i) => ({ ...q, currentHarvesters: i === 0 ? q.maxHarvesters : 0 }));
    sim.ctx.commit('spice', 'zones', z);
    sim.ctx.commit('spice', 'lastRebalanceTick', -1000);
  }
  const rebalances = (sim: Simulation) => {
    const seen: string[] = [];
    sim.bus.onPublish = (e) => { if (e.type === 'SPICE_REBALANCED') seen.push((e.payload as { reason: string }).reason); };
    return seen;
  };
  it('does nothing while switched off', () => {
    const sim = mk(); sim.setAutopilot(false); const seen = rebalances(sim);
    degrade(sim); for (let i = 0; i < 20; i++) sim.tick();
    expect(seen.filter((r) => r === 'AUTOPILOT')).toEqual([]);
  });
  it('rebalances when it is on and the gain is worth it, and not again within 8 ticks', () => {
    const sim = mk(); sim.setAutopilot(true); const seen = rebalances(sim);
    degrade(sim); sim.tick();
    expect(seen.filter((r) => r === 'AUTOPILOT').length).toBe(1);
    const t = sim.state.clock.tick;
    degrade(sim); sim.ctx.commit('spice', 'lastRebalanceTick', t); // degrade again, but the last rebalance was this tick
    for (let i = 0; i < 6; i++) sim.tick();
    expect(seen.filter((r) => r === 'AUTOPILOT').length, 'no thrashing inside the 8-tick window').toBe(1);
  });
  it('does not rebalance when the allocation is already near-optimal (gain below 6%)', () => {
    const sim = mk(); sim.rebalanceFleet(); sim.tick(); sim.setAutopilot(true); const seen = rebalances(sim);
    expect(sim.state.optimization.yieldGainPct).toBeLessThan(6);
    sim.ctx.commit('spice', 'lastRebalanceTick', -1000);
    sim.tick();
    expect(seen.filter((r) => r === 'AUTOPILOT')).toEqual([]);
  });
});

describe('recall and hazard locks', () => {
  it('operator recall parks every crawler and output falls to zero; release restores them', () => {
    const sim = mk();
    sim.recallCrawlers(true); sim.tick();
    expect(sim.state.harvesters.every((h) => h.parkedBy === 'OPERATOR' && h.state === 'IDLE')).toBe(true);
    expect(sim.state.spiceYieldKgHr).toBe(0);
    sim.recallCrawlers(false); sim.tick();
    expect(sim.state.harvesters.every((h) => !h.parkedBy && h.state === 'HARVESTING')).toBe(true);
    expect(sim.state.spiceYieldKgHr).toBeGreaterThan(0);
  });
  it('a lock parks that zone\'s crawlers; releasing it sets them back to work', () => {
    const sim = mk(); const zid = sim.state.zones[0].id;
    sim.setZoneLock(zid, true); sim.tick();
    expect(sim.state.harvesters.filter((h) => h.zoneId === zid).every((h) => h.parkedBy === 'HAZARD_LOCK' && h.state === 'IDLE')).toBe(true);
    sim.setZoneLock(zid, false); sim.tick();
    expect(sim.state.harvesters.filter((h) => h.zoneId === zid).every((h) => !h.parkedBy && h.state === 'HARVESTING')).toBe(true);
  });
});

describe('rebalance rules', () => {
  it('never reassigns crawlers out of a locked zone, and never deploys more than the configured total', () => {
    const sim = mk(); const zid = sim.state.zones[0].id;
    sim.setZoneLock(zid, true); sim.tick();
    const lockedBefore = sim.state.zones.find((z) => z.id === zid)!.currentHarvesters;
    expect(lockedBefore).toBeGreaterThan(0);
    sim.rebalanceFleet({ totalHarvesters: 10 });
    const z = sim.state.zones.find((q) => q.id === zid)!;
    expect(z.status).toBe('HAZARD_LOCK');
    expect(z.currentHarvesters).toBe(lockedBefore);
    expect(sum(sim.state.zones.map((q) => q.currentHarvesters))).toBeLessThanOrEqual(Math.max(10, lockedBefore));
  });
  it('clamps the risk ceiling to 5..200 and the storm drag to 0..0.6', () => {
    const sim = mk();
    sim.rebalanceFleet({ maxRiskCeiling: 5000, stormDrag: 9 });
    expect(sim.state.optimizationConfig.maxRiskCeiling).toBe(200);
    expect(sim.state.optimizationConfig.stormDrag).toBe(0.6);
    sim.rebalanceFleet({ maxRiskCeiling: -50, stormDrag: -1 });
    expect(sim.state.optimizationConfig.maxRiskCeiling).toBe(5);
    expect(sim.state.optimizationConfig.stormDrag).toBe(0);
  });
});

describe('market price', () => {
  it('rises as the depot reserve falls (scarcity)', () => {
    const lo = mk(); lo.ctx.commit('spice', 'spiceReserveKg', 0); lo.tick();
    const hi = mk(); hi.ctx.commit('spice', 'spiceReserveKg', 40000); hi.tick();
    expect(lo.state.economy.priceSolaris).toBeGreaterThan(hi.state.economy.priceSolaris);
    expect(lo.state.economy.scarcityIndex).toBeGreaterThan(hi.state.economy.scarcityIndex);
  });
});
