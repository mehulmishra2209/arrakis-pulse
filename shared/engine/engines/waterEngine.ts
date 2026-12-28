/**
 * ENGINE 3: Water resource management.
 *
 * Owns: state.water (reservoirs, sites, policy, allocation, forecast).
 * Publishes: WATER_ALLOCATION_CHANGED, WATER_SCARCITY_CONSTRAINT, WATER_DEMAND_CHANGED,
 *            WATER_EMERGENCY, WATER_RECOVERED, WATER_CARGO_LOADED, WATER_RESUPPLIED.
 * Consumes:  HAZARD_LOCK_ENGAGED/RELEASED (idle crawlers stop drawing coolant),
 *            SPICE_REBALANCED (optimiser's cooling need becomes a demand to allocate),
 *            SCENARIO_CHANGED, ENVIRONMENT_UPDATED (real-weather mode switch), FLEET_ARRIVED_AT_SITE (tanker pickup), FLEET_DELIVERED (resupply).
 *
 * The allocation this engine publishes is what throttles spice extraction: spice output is
 * multiplied by `allocation.throttle` (granted cooling / requested cooling).
 */
import type { EventBus } from '../events';
import type { SimContext } from '../context';
import { round1, round2 } from '../context';
import type { SimulationState, WaterAllocation, WaterMode, WaterPolicy, WaterState } from '../types';
import { grossCoolingDemandLph, updateWaterIntelligence, WATER_TICK_HOURS } from '../waterModel';

/** Continuous share of the nominal cooling budget the reservoir level can support. */
export function availabilityForReserve(reservePct: number): number {
  if (reservePct >= 45) return 1;
  if (reservePct >= 22) return 0.5 + ((reservePct - 22) / 23) * 0.5;
  if (reservePct >= 8) return 0.2 + ((reservePct - 8) / 14) * 0.3;
  return 0.15;
}

const MODE_CAP: Record<WaterMode, number> = { NORMAL: 1, CONSERVE: 0.7, EMERGENCY: 0.3 };

export function nextWaterMode(prev: WaterMode, reservePct: number, days: number, netLph: number): WaterMode {
  const imminent = netLph < 0 && days < 0.12;
  if (reservePct < 22 || imminent) return 'EMERGENCY';
  if (prev === 'EMERGENCY') return reservePct >= 26 && days >= 0.25 ? 'CONSERVE' : 'EMERGENCY';
  if (prev === 'CONSERVE') return reservePct >= 44 ? 'NORMAL' : 'CONSERVE';
  return reservePct < 40 ? 'CONSERVE' : 'NORMAL';
}

export function computeAllocation(s: SimulationState, reason: string): WaterAllocation {
  const prev = s.water.allocation;
  const demand = grossCoolingDemandLph(s.harvesters, s.zones);
  const auto = nextWaterMode(prev.mode, s.water.reservePct, s.water.daysRemaining, s.water.netBalanceLph);
  const mode = prev.override ?? auto;
  const availability = Math.min(availabilityForReserve(s.water.reservePct), MODE_CAP[mode]);
  const budget = s.optimizationConfig.waterBudgetLph * availability;
  const granted = Math.min(demand, budget);
  return {
    mode,
    override: prev.override,
    availabilityFactor: round2(availability),
    coolingBudgetLph: round1(budget),
    coolingDemandLph: round1(demand),
    coolingGrantedLph: round1(granted),
    throttle: demand > 0 ? round2(granted / demand) : 1,
    populationLph: s.water.breakdown.populationDrawLph,
    reason,
  };
}

function refreshWater(ctx: SimContext, allocation: WaterAllocation, advance: boolean, policy?: WaterPolicy): WaterState {
  const s = ctx.state;
  return updateWaterIntelligence({
    cycle: s.cycle,
    scenario: s.scenario,
    reservoirs: s.water.reservoirs,
    policy: policy ?? s.water.policy,
    zones: s.zones,
    harvesters: s.harvesters,
    history: s.water.history,
    sites: s.water.sites,
    allocation,
    coolingThrottle: allocation.throttle,
    vaporatorEfficiency: s.scenarioConfig.vaporatorEfficiency,
    ...(s.environment ? { weather: s.environment.forcing } : {}),
    advance,
  });
}

/** Recompute the allocation from current demand and reserves, and publish whatever changed. */
export function reconcileAllocation(ctx: SimContext, reason: string, policy?: WaterPolicy) {
  const s = ctx.state;
  const prev = s.water.allocation;
  const next = computeAllocation(s, reason);
  ctx.commit('water', 'water', refreshWater(ctx, next, false, policy));

  const demandMoved = Math.abs(next.coolingDemandLph - prev.coolingDemandLph) >= 8;
  const modeMoved = next.mode !== prev.mode;
  const grantMoved = Math.abs(next.coolingGrantedLph - prev.coolingGrantedLph) >= 5;
  const throttleMoved = Math.abs(next.throttle - prev.throttle) >= 0.03;

  if (demandMoved) {
    ctx.emit('WATER_DEMAND_CHANGED', 'water', {
      demandLph: next.coolingDemandLph,
      prev: prev.coolingDemandLph,
      reason,
    });
  }
  if (modeMoved || grantMoved) {
    ctx.emit('WATER_ALLOCATION_CHANGED', 'water', {
      mode: next.mode,
      prev: prev.mode,
      budgetLph: next.coolingBudgetLph,
      demandLph: next.coolingDemandLph,
      grantedLph: next.coolingGrantedLph,
      throttle: next.throttle,
      reason,
    });
  }
  if (throttleMoved) {
    ctx.emit('WATER_SCARCITY_CONSTRAINT', 'water', { throttle: next.throttle, prev: prev.throttle, reason });
  }
  if (modeMoved && next.mode === 'EMERGENCY') {
    ctx.emit('WATER_EMERGENCY', 'water', { reservePct: s.water.reservePct, daysRemaining: s.water.daysRemaining });
  } else if (modeMoved && prev.mode === 'EMERGENCY') {
    ctx.emit('WATER_RECOVERED', 'water', { reservePct: s.water.reservePct });
  }
}

export function waterTick(ctx: SimContext) {
  const s = ctx.state;
  // Vaporator sites fill their caches for tanker pickup.
  // (Under drought the same vaporator efficiency collapse that starves the cisterns starves the caches.)
  const siteEff = s.scenario === 'drought' ? s.scenarioConfig.vaporatorEfficiency : 1;
  // Real humidity changes what the vaporator sites can pull from the air (REPLAY/HYBRID only).
  const envEff = s.environment ? s.environment.forcing.vaporatorFactor : 1;
  const sites = s.water.sites.map((site) => ({
    ...site,
    cacheL: Math.min(site.cacheCapacityL, Math.round(site.cacheL + site.productionLph * siteEff * envEff * WATER_TICK_HOURS)),
  }));
  ctx.commit('water', 'water', { ...s.water, sites });

  // Decide this tick's allocation from current reserves, then advance the mass-balance with it.
  reconcileAllocation(ctx, reasonFor(s));
  ctx.commit('water', 'water', refreshWater(ctx, ctx.state.water.allocation, true));
}

function reasonFor(s: SimulationState): string {
  const a = s.water.allocation;
  return `Reserve ${s.water.reservePct}% → ${a.mode.toLowerCase()} allocation`;
}

function addToReservoirs(water: WaterState, liters: number): WaterState {
  const headroom = water.totalCapacityL - water.totalReserveL;
  const reservoirs = water.reservoirs.map((r) => {
    const share = headroom > 0 ? (r.capacityL - r.currentL) / headroom : 0;
    return { ...r, currentL: Math.min(r.capacityL, Math.round(r.currentL + liters * share)) };
  });
  const total = reservoirs.reduce((sum, r) => sum + r.currentL, 0);
  const pct = round1((total / water.totalCapacityL) * 100);
  return {
    ...water,
    reservoirs,
    totalReserveL: total,
    reservePct: pct,
    daysRemaining: water.netBalanceLph >= 0 ? 99.9 : round1(total / (Math.abs(water.netBalanceLph) * 24)),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export function setWaterPolicy(ctx: SimContext, policy: WaterPolicy) {
  reconcileAllocation(ctx, 'Operator policy change', policy);
  ctx.commit('water', 'water', { ...ctx.state.water, policy });
  ctx.commit('water', 'water', refreshWater(ctx, ctx.state.water.allocation, false, policy));
}

export function setWaterOverride(ctx: SimContext, mode: WaterMode | null) {
  const s = ctx.state;
  // Releasing an override re-derives the automatic mode from the current reserve straight away
  // (hysteresis applies to automatic transitions, not to an operator handing control back).
  const resumed = mode === null ? nextWaterMode('NORMAL', s.water.reservePct, s.water.daysRemaining, s.water.netBalanceLph) : s.water.allocation.mode;
  ctx.commit('water', 'water', { ...s.water, allocation: { ...s.water.allocation, override: mode, mode: resumed } });
  reconcileAllocation(ctx, mode ? `Operator override: ${mode}` : 'Operator released override');
}

export function registerWaterEngine(bus: EventBus<SimContext>) {
  bus.subscribe('HAZARD_LOCK_ENGAGED', 'water', (ev, ctx) =>
    reconcileAllocation(ctx, `Cooling demand dropped: ${ev.payload.zoneName} locked`));
  bus.subscribe('HAZARD_LOCK_RELEASED', 'water', (ev, ctx) =>
    reconcileAllocation(ctx, `Cooling demand restored: ${ev.payload.zoneName} reopened`));
  bus.subscribe('SPICE_REBALANCED', 'water', (_ev, ctx) =>
    reconcileAllocation(ctx, 'Optimizer rebalance changed cooling requirement'));
  bus.subscribe('SCENARIO_CHANGED', 'water', (ev, ctx) =>
    reconcileAllocation(ctx, `Scenario ${ev.payload.scenario}`));
  // Mode switches take effect immediately; hourly replay updates are picked up by the next water tick anyway.
  bus.subscribe('ENVIRONMENT_UPDATED', 'water', (ev, ctx) => {
    if (ev.payload.reason === 'mode-change') reconcileAllocation(ctx, `Environment ${ev.payload.mode}`);
  });

  bus.subscribe('FLEET_ARRIVED_AT_SITE', 'water', (ev, ctx) => {
    const s = ctx.state;
    const site = s.water.sites.find((w) => w.id === ev.payload.siteId);
    if (!site) return;
    const liters = Math.min(ev.payload.requestL, site.cacheL);
    ctx.commit('water', 'water', {
      ...s.water,
      sites: s.water.sites.map((w) => (w.id === site.id ? { ...w, cacheL: w.cacheL - liters } : w)),
    });
    ctx.emit('WATER_CARGO_LOADED', 'water', { unitId: ev.payload.unitId, siteId: site.id, liters });
  });

  bus.subscribe('FLEET_DELIVERED', 'water', (ev, ctx) => {
    if (ev.payload.cargo !== 'WATER') return;
    const s = ctx.state;
    const next = addToReservoirs(s.water, ev.payload.amount);
    ctx.commit('water', 'water', next);
    ctx.emit('WATER_RESUPPLIED', 'water', {
      unitId: ev.payload.unitId,
      liters: ev.payload.amount,
      reservePct: next.reservePct,
    });
    reconcileAllocation(ctx, `Tanker resupply +${Math.round(ev.payload.amount)} L`);
  });
}

