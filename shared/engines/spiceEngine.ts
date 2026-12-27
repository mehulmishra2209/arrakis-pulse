/**
 * ENGINE 1: Spice economy & predictive analytics.
 *
 * Owns: zones, harvesters, optimisation, economy, yield forecast, spice reserve.
 * Publishes: SPICE_BATCH_READY, SPICE_THROUGHPUT_CHANGED, SPICE_ZONE_STATUS_CHANGED,
 *            SPICE_REBALANCED, SPICE_CARGO_LOADED, SPICE_DELIVERY_SETTLED.
 * Consumes:  WATER_SCARCITY_CONSTRAINT / WATER_ALLOCATION_CHANGED (cooling throttle caps output),
 *            HAZARD_LOCK_* and HAZARD_ZONE_EXPOSURE_CHANGED (sandworm proximity degrades or halts
 *            extraction), FLEET_ARRIVED_AT_ZONE / FLEET_DELIVERED (pickup and settlement),
 *            SCENARIO_CHANGED (storm drag, crawler faults),
 *            SECURITY_TAMPER_DETECTED / SECURITY_INTEGRITY_RESTORED (revenue escrow while the ledger is untrusted).
 *
 * Extracted spice accumulates in a per-zone field buffer. It only becomes depot reserve (and
 * revenue) when a hauler physically delivers it, so routing and hazards directly shape the economy.
 */
import type { EventBus } from '../events';
import type { SimContext } from '../context';
import { clamp, effectiveStormDrag, round1, round2 } from '../context';
import { buildHarvestersFromZones } from '../initialState';
import { optimizeSpiceExtraction, zoneYield } from '../spiceOptimizer';
import { availabilityForReserve } from './waterEngine';
import type {
  HarvesterUnit,
  OptimizationInput,
  SimulationState,
  SpiceEconomy,
  SpiceZone,
  YieldForecastPoint,
} from '../types';

export const FIELD_BUFFER_CAP_KG = 1200;
export const BATCH_READY_KG = 280;
export const SPICE_TICK_HOURS = 0.25;

const THREAT_RISK_FACTOR = { NOMINAL: 1, ELEVATED: 0.95, HIGH: 0.85, CRITICAL: 0.7 } as const;

interface ZoneProduction {
  zone: SpiceZone;
  potential: number;
  loss: { water: number; hazard: number; storm: number; transport: number; lock: number; fault: number };
}

/** Pure production model. Applies each limiter in sequence so losses can be attributed to causes. */
export function computeProduction(s: SimulationState): ZoneProduction[] {
  const stormDrag = effectiveStormDrag(s);
  const throttle = s.water.allocation.throttle;
  return s.zones.map((z) => {
    const planned = z.currentHarvesters;
    const active = s.harvesters.filter((h) => h.zoneId === z.id && h.state === 'HARVESTING').length;
    const open = { ...z, status: 'ACTIVE' as const };
    const potential = zoneYield(open, planned, 0.04);
    const exposure = s.hazard.zoneExposure.find((e) => e.zoneId === z.id)?.efficiencyFactor ?? 1;
    const loss = { water: 0, hazard: 0, storm: 0, transport: 0, lock: 0, fault: 0 };

    let v = potential;
    if (z.status === 'HAZARD_LOCK') {
      loss.lock = potential;
      v = 0;
    } else {
      const afterFault = zoneYield(open, active, 0.04);
      loss.fault = potential - afterFault;
      const afterStorm = zoneYield(open, active, stormDrag);
      loss.storm = afterFault - afterStorm;
      const afterWater = afterStorm * throttle;
      loss.water = afterStorm - afterWater;
      const afterHazard = afterWater * exposure;
      loss.hazard = afterWater - afterHazard;
      const bufferFactor = z.stockKg >= FIELD_BUFFER_CAP_KG ? 0 : z.stockKg > FIELD_BUFFER_CAP_KG * 0.9 ? 0.5 : 1;
      v = afterHazard * bufferFactor;
      loss.transport = afterHazard - v;
    }
    const limiters: SpiceZone['limiters'] = [];
    const floor = Math.max(1, potential * 0.02);
    if (z.status === 'HAZARD_LOCK') limiters.push('LOCK');
    if (loss.fault > floor) limiters.push('FAULT');
    if (loss.storm > floor) limiters.push('STORM');
    if (loss.water > floor) limiters.push('WATER');
    if (loss.hazard > floor) limiters.push('HAZARD');
    if (loss.transport > floor) limiters.push('TRANSPORT');
    return {
      zone: { ...z, liveYieldKgHr: round1(v), efficiency: potential > 0 ? round2(v / potential) : 1, limiters },
      potential,
      loss,
    };
  });
}

function applyProduction(ctx: SimContext, prod: ZoneProduction[]) {
  const s = ctx.state;
  const live = prod.reduce((sum, p) => sum + p.zone.liveYieldKgHr, 0);
  const potential = prod.reduce((sum, p) => sum + p.potential, 0);
  const loss = { water: 0, hazard: 0, storm: 0, transport: 0, lock: 0, fault: 0 };
  for (const p of prod) for (const k of Object.keys(loss) as Array<keyof typeof loss>) loss[k] += p.loss[k];
  ctx.commit('spice', 'zones', prod.map((p) => p.zone));
  ctx.commit('spice', 'spiceYieldKgHr', round1(live));
  const econ: SpiceEconomy = {
    ...s.economy,
    productionEfficiency: potential > 0 ? round2(live / potential) : 1,
    potentialYieldKgHr: round1(potential),
    limiterLossKgHr: {
      water: round1(loss.water),
      hazard: round1(loss.hazard),
      storm: round1(loss.storm),
      transport: round1(loss.transport),
      lock: round1(loss.lock),
      fault: round1(loss.fault),
    },
  };
  ctx.commit('spice', 'economy', econ);
}

/** Recompute production immediately and publish a throughput change if it moved materially. */
function refreshEfficiency(ctx: SimContext, limiter: string, zoneId: string | null, reason: string) {
  const prev = ctx.state.economy.productionEfficiency;
  if (limiter === 'WATER') updateHarvesters(ctx, false);
  applyProduction(ctx, computeProduction(ctx.state));
  const next = ctx.state.economy.productionEfficiency;
  if (Math.abs(next - prev) >= 0.03) {
    ctx.emit('SPICE_THROUGHPUT_CHANGED', 'spice', { efficiency: next, prev, limiter, zoneId, reason });
  }
}

/**
 * Crawlers run at reduced duty when cooling water is throttled, so they sink fewer tons of
 * sand-pounding energy into the ground: seismic signature scales with the granted cooling ratio.
 * `tickUpdate=false` recomputes signatures (after a water event) without ageing faulty crawlers.
 */
function updateHarvesters(ctx: SimContext, tickUpdate = true) {
  const s = ctx.state;
  const duty = 0.6 + 0.4 * s.water.allocation.throttle;
  const next: HarvesterUnit[] = s.harvesters.map((h, idx) => {
    const zone = s.zones.find((z) => z.id === h.zoneId);
    const baseVib = zone ? 50 + zone.seismicSensitivity * 18 : 55;
    const parked = h.parkedBy != null;
    const faulted = s.scenario === 'harvester_fault' && idx === 1 && !parked;
    const state: HarvesterUnit['state'] = parked ? 'IDLE' : faulted ? 'FAULT' : 'HARVESTING';
    const vibrationDb =
      state === 'IDLE' ? 6 : Math.round((baseVib + (faulted ? 34 : Math.sin(s.cycle * 0.8 + idx) * 4)) * duty);
    return {
      ...h,
      state,
      vibrationDb,
      integrityPct: faulted && tickUpdate ? Math.max(42, h.integrityPct - 1) : h.integrityPct,
      spiceLoadKg: Math.round(zone ? zone.stockKg / Math.max(1, zone.currentHarvesters) : 0),
    };
  });
  ctx.commit('spice', 'harvesters', next);
}

function effectiveConstraints(s: SimulationState) {
  const threat = THREAT_RISK_FACTOR[s.sandworm.threatLevel];
  const storm = s.scenario === 'coriolis_storm' ? 0.85 : 1;
  return {
    waterBudgetLph: Math.max(0, Math.round(s.water.allocation.coolingBudgetLph)),
    maxRiskCeiling: Math.round(s.optimizationConfig.maxRiskCeiling * threat * storm * 10) / 10,
    stormDrag: effectiveStormDrag(s),
  };
}

function marketPrice(s: SimulationState) {
  const stockPressure = clamp((20000 - s.spiceReserveKg) / 20000, -0.3, 0.6);
  const scarcity = round2(stockPressure + s.sandworm.threatIndex / 500);
  return { scarcity, price: Math.round(clamp(640 * (1 + 0.3 * scarcity), 540, 980)) };
}

/**
 * Predictive yield model (12 ticks ahead). Scales today's live output by how the two forward
 * risks evolve: cooling water (reserve trend through the availability curve) and breach
 * probability (the sandworm forecast, extrapolated beyond its 30-minute horizon).
 */
export function buildYieldForecast(s: SimulationState): YieldForecastPoint[] {
  const live = s.spiceYieldKgHr;
  const cap = s.water.totalCapacityL;
  const demand = Math.max(1, s.water.allocation.coolingDemandLph);
  const t = s.sandworm.forecastTimeline;
  const slopePerMin = t.length > 1 ? (t[t.length - 1].riskPct - t[0].riskPct) / Math.max(1, t[t.length - 1].offsetMin) : 0;
  const risk0 = s.sandworm.breachProbabilityPct;
  const throttle0 = Math.max(0.05, s.water.allocation.throttle);
  const loss0 = 0.5 * (risk0 / 100);
  const out: YieldForecastPoint[] = [];
  for (let h = 0; h <= 12; h++) {
    const pct = clamp(s.water.reservePct + ((s.water.netBalanceLph * SPICE_TICK_HOURS * h) / cap) * 100, 0, 100);
    const budget = s.optimizationConfig.waterBudgetLph * availabilityForReserve(pct);
    const throttleH = Math.min(1, budget / demand);
    const waterFactor = clamp(throttleH / throttle0, 0, 1.25);
    const riskH = clamp(risk0 + slopePerMin * 15 * h, 2, 99);
    const lossH = 0.5 * (riskH / 100);
    const expected = live * waterFactor * ((1 - lossH) / (1 - loss0));
    const spread = 0.05 + 0.015 * h;
    out.push({
      tickOffset: h,
      expectedKgHr: round1(expected),
      lowKgHr: round1(expected * (1 - spread)),
      highKgHr: round1(expected * (1 + spread)),
      waterFactor: round2(waterFactor),
      hazardLoss: round2(lossH),
    });
  }
  return out;
}

export function spiceTick(ctx: SimContext) {
  const s = ctx.state;
  updateHarvesters(ctx);

  // Production model -> field buffers
  const prod = computeProduction(ctx.state);
  const crossings: SpiceZone[] = [];
  const zonesAfter = prod.map((p) => {
    const gained = p.zone.liveYieldKgHr * SPICE_TICK_HOURS;
    const stock = Math.min(FIELD_BUFFER_CAP_KG, round1(p.zone.stockKg + gained));
    const before = s.zones.find((z) => z.id === p.zone.id)!;
    if (before.stockKg < BATCH_READY_KG && stock >= BATCH_READY_KG) crossings.push(p.zone);
    return { ...p.zone, stockKg: stock, extractedTotalKg: round1(p.zone.extractedTotalKg + gained) };
  });
  applyProduction(ctx, prod.map((p, i) => ({ ...p, zone: zonesAfter[i] })));
  for (const z of crossings) {
    const zz = ctx.state.zones.find((q) => q.id === z.id)!;
    ctx.emit('SPICE_BATCH_READY', 'spice', { zoneId: z.id, zoneName: z.name, stockKg: zz.stockKg });
  }

  // Optimiser (recommendation) under *effective* constraints
  const eff = effectiveConstraints(s);
  ctx.commit('spice', 'optimizationEffective', eff);
  ctx.commit(
    'spice',
    'optimization',
    optimizeSpiceExtraction({ zones: ctx.state.zones, totalHarvesters: s.optimizationConfig.totalHarvesters, ...eff }),
  );

  // Economy
  const { scarcity, price } = marketPrice(ctx.state);
  const buffer = ctx.state.zones.reduce((sum, z) => sum + z.stockKg, 0);
  ctx.commit('spice', 'economy', {
    ...ctx.state.economy,
    priceSolaris: price,
    scarcityIndex: scarcity,
    fieldBufferKg: round1(buffer),
    fieldBufferCapKg: FIELD_BUFFER_CAP_KG * ctx.state.zones.length,
  });
  ctx.commit('spice', 'yieldForecast', buildYieldForecast(ctx.state));

  // Autopilot: apply the optimiser's rebalance when it is worth it and not thrashing.
  const opt = ctx.state.optimization;
  if (ctx.state.autopilot && s.clock.tick - ctx.state.lastRebalanceTick >= 8 && opt.yieldGainPct >= 6) {
    applyRebalance(ctx, 'AUTOPILOT');
  }
}

export function applyRebalance(ctx: SimContext, reason: string, custom?: Partial<OptimizationInput>) {
  const s = ctx.state;
  const cfg = {
    totalHarvesters: Math.max(0, Math.floor(custom?.totalHarvesters ?? s.optimizationConfig.totalHarvesters)),
    waterBudgetLph: Math.max(0, custom?.waterBudgetLph ?? s.optimizationConfig.waterBudgetLph),
    maxRiskCeiling: clamp(custom?.maxRiskCeiling ?? s.optimizationConfig.maxRiskCeiling, 5, 200),
    stormDrag: clamp(custom?.stormDrag ?? s.optimizationConfig.stormDrag, 0, 0.6),
  };
  ctx.commit('spice', 'optimizationConfig', cfg);
  const eff = effectiveConstraints({ ...s, optimizationConfig: cfg, water: s.water });

  // Locked zones keep their crawlers (they will come back online); only the free pool is rebalanced.
  const lockedCrawlers = s.zones.filter((z) => z.status === 'HAZARD_LOCK').reduce((n, z) => n + z.currentHarvesters, 0);
  const solved = optimizeSpiceExtraction({
    zones: s.zones,
    totalHarvesters: Math.max(0, cfg.totalHarvesters - lockedCrawlers),
    ...eff,
  });
  const allParked = s.harvesters.length > 0 && s.harvesters.every((h) => h.parkedBy === 'OPERATOR' || h.parkedBy === 'HAZARD_LOCK');
  const operatorRecalled = allParked && s.harvesters.some((h) => h.parkedBy === 'OPERATOR');

  const zones = s.zones.map((z) => {
    if (z.status === 'HAZARD_LOCK') return z;
    const alloc = solved.allocations.find((a) => a.zoneId === z.id);
    return alloc ? { ...z, currentHarvesters: alloc.optimalHarvesters } : z;
  });
  let harvesters = buildHarvestersFromZones(zones);
  if (operatorRecalled) {
    harvesters = harvesters.map((h) => (h.parkedBy ? h : { ...h, state: 'IDLE', vibrationDb: 6, parkedBy: 'OPERATOR' as const }));
  }
  ctx.commit('spice', 'zones', zones);
  ctx.commit('spice', 'harvesters', harvesters);
  ctx.commit('spice', 'optimization', solved);
  ctx.commit('spice', 'lastRebalanceTick', s.clock.tick);
  applyProduction(ctx, computeProduction(ctx.state));

  ctx.emit('SPICE_REBALANCED', 'spice', {
    reason,
    harvestersDeployed: solved.harvestersDeployed + lockedCrawlers,
    yieldGainPct: solved.yieldGainPct,
    waterNeedLph: solved.optimalWaterUsedLph,
    riskScore: solved.optimalRiskScore,
  });
}

export function setAutopilot(ctx: SimContext, on: boolean) {
  ctx.commit('spice', 'autopilot', on);
}

/** Operator recall: park every crawler (or release the park). Hazard-locked zones stay locked. */
export function setFleetRecall(ctx: SimContext, recall: boolean) {
  const s = ctx.state;
  const harvesters = s.harvesters.map((h) => {
    if (recall) {
      return h.parkedBy ? h : { ...h, state: 'IDLE' as const, vibrationDb: 6, parkedBy: 'OPERATOR' as const };
    }
    return h.parkedBy === 'OPERATOR' ? { ...h, parkedBy: null, state: 'HARVESTING' as const } : h;
  });
  ctx.commit('spice', 'harvesters', harvesters);
  refreshEfficiency(ctx, 'OPERATOR', null, recall ? 'Operator recalled crawler fleet' : 'Operator redeployed crawler fleet');
}

export function registerSpiceEngine(bus: EventBus<SimContext>) {
  bus.subscribe('HAZARD_LOCK_ENGAGED', 'spice', (ev, ctx) => {
    const s = ctx.state;
    const zone = s.zones.find((z) => z.id === ev.payload.zoneId);
    if (!zone || zone.status === 'HAZARD_LOCK') return;
    ctx.commit('spice', 'zones', s.zones.map((z) => (z.id === zone.id ? { ...z, status: 'HAZARD_LOCK' as const } : z)));
    ctx.commit(
      'spice',
      'harvesters',
      s.harvesters.map((h) =>
        h.zoneId === zone.id
          ? { ...h, state: 'IDLE' as const, vibrationDb: 6, parkedBy: h.parkedBy ?? ('HAZARD_LOCK' as const) }
          : h,
      ),
    );
    ctx.emit('SPICE_ZONE_STATUS_CHANGED', 'spice', {
      zoneId: zone.id,
      zoneName: zone.name,
      status: 'HAZARD_LOCK',
      prev: zone.status,
      reason: 'Crawlers recalled to carryall standby',
    });
    refreshEfficiency(ctx, 'LOCK', zone.id, `${zone.name} halted by hazard lock`);
  });

  bus.subscribe('HAZARD_LOCK_RELEASED', 'spice', (ev, ctx) => {
    const s = ctx.state;
    const zone = s.zones.find((z) => z.id === ev.payload.zoneId);
    if (!zone || zone.status !== 'HAZARD_LOCK') return;
    ctx.commit('spice', 'zones', s.zones.map((z) => (z.id === zone.id ? { ...z, status: 'ACTIVE' as const } : z)));
    ctx.commit(
      'spice',
      'harvesters',
      s.harvesters.map((h) =>
        h.zoneId === zone.id && h.parkedBy === 'HAZARD_LOCK'
          ? { ...h, parkedBy: null, state: 'HARVESTING' as const }
          : h,
      ),
    );
    ctx.emit('SPICE_ZONE_STATUS_CHANGED', 'spice', {
      zoneId: zone.id,
      zoneName: zone.name,
      status: 'ACTIVE',
      prev: 'HAZARD_LOCK',
      reason: 'Crawlers redeployed',
    });
    refreshEfficiency(ctx, 'LOCK', zone.id, `${zone.name} reopened`);
  });

  bus.subscribe('HAZARD_ZONE_EXPOSURE_CHANGED', 'spice', (ev, ctx) =>
    refreshEfficiency(ctx, 'HAZARD', ev.payload.zoneId, `${ev.payload.zoneName} exposure ${ev.payload.band}`));

  bus.subscribe('WATER_SCARCITY_CONSTRAINT', 'spice', (ev, ctx) =>
    refreshEfficiency(ctx, 'WATER', null, ev.payload.reason));

  bus.subscribe('WATER_ALLOCATION_CHANGED', 'spice', (ev, ctx) =>
    refreshEfficiency(ctx, 'WATER', null, `Water ${ev.payload.mode}: ${ev.payload.reason}`));

  bus.subscribe('SCENARIO_CHANGED', 'spice', (ev, ctx) => {
    const eff = effectiveConstraints(ctx.state);
    ctx.commit('spice', 'optimizationEffective', eff);
    refreshEfficiency(ctx, 'STORM', null, `Scenario ${ev.payload.scenario}`);
  });

  bus.subscribe('FLEET_ARRIVED_AT_ZONE', 'spice', (ev, ctx) => {
    const s = ctx.state;
    const zone = s.zones.find((z) => z.id === ev.payload.zoneId);
    if (!zone) return;
    const kg = round1(Math.min(ev.payload.requestKg, zone.stockKg));
    ctx.commit('spice', 'zones', s.zones.map((z) => (z.id === zone.id ? { ...z, stockKg: round1(z.stockKg - kg) } : z)));
    ctx.emit('SPICE_CARGO_LOADED', 'spice', { unitId: ev.payload.unitId, zoneId: zone.id, kg });
  });

  bus.subscribe('FLEET_DELIVERED', 'spice', (ev, ctx) => {
    if (ev.payload.cargo !== 'SPICE') return;
    const s = ctx.state;
    const kg = ev.payload.amount;
    const price = s.economy.priceSolaris;
    const revenue = Math.round(kg * price);
    const held = s.economy.settlementHold;
    // The spice is physically in the vault either way; while the books cannot be trusted the money is escrowed.
    ctx.commit('spice', 'spiceReserveKg', round1(s.spiceReserveKg + kg));
    ctx.commit('spice', 'economy', {
      ...s.economy,
      deliveredKgTotal: round1(s.economy.deliveredKgTotal + kg),
      revenueSolarisTotal: s.economy.revenueSolarisTotal + (held ? 0 : revenue),
      escrowSolaris: s.economy.escrowSolaris + (held ? revenue : 0),
    });
    ctx.emit('SPICE_DELIVERY_SETTLED', 'spice', {
      unitId: ev.payload.unitId,
      zoneId: ev.payload.originId,
      zoneName: ev.payload.originName,
      kg,
      priceSolaris: price,
      revenue,
      escrowed: held,
    });
  });

  bus.subscribe('SECURITY_TAMPER_DETECTED', 'spice', (_ev, ctx) => {
    if (!ctx.state.economy.settlementHold) ctx.commit('spice', 'economy', { ...ctx.state.economy, settlementHold: true });
  });
  bus.subscribe('SECURITY_INTEGRITY_RESTORED', 'spice', (_ev, ctx) => {
    const e = ctx.state.economy;
    ctx.commit('spice', 'economy', { ...e, settlementHold: false, revenueSolarisTotal: e.revenueSolarisTotal + e.escrowSolaris, escrowSolaris: 0 });
  });
}
