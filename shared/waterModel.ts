import type {
  HarvesterUnit,
  ScenarioPreset,
  SpiceZone,
  WaterAllocation,
  WaterForecast,
  WaterPolicy,
  WaterReservoir,
  WaterSite,
  WaterState,
} from './types';
import type { WaterForcing } from './environment';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

const r1 = (v: number) => Math.round(v * 10) / 10;

export const WATER_TICK_HOURS = 0.25;
const BASE_VAPORATOR_LPH = 240;
const BASE_POPULATION_LPH = 560;

/** Gross cooling water the active crawler fleet asks for (before recycling), L/hr. */
export function grossCoolingDemandLph(harvesters: HarvesterUnit[], zones: SpiceZone[]): number {
  return harvesters.reduce((sum, h) => {
    if (h.state === 'IDLE' || h.state === 'RECALLING') return sum;
    const z = zones.find((zn) => zn.id === h.zoneId);
    if (z?.status === 'HAZARD_LOCK') return sum;
    const base = z ? z.coolingWaterPerHarvester : 42;
    return sum + base * (h.state === 'FAULT' ? 1.35 : 1.0);
  }, 0);
}

export interface WaterFlows {
  vaporatorsLph: number;
  stillsuitReclaimLph: number;
  harvesterCoolingDrawLph: number;
  populationDrawLph: number;
  evaporationLossLph: number;
  /** Only set while a REPLAY/HYBRID environment is active. */
  rainfallLph?: number;
  inflowLph: number;
  outflowLph: number;
  netBalanceLph: number;
}

/** Pure mass-balance for one instant. Shared by the live model and every forecast branch. */
export function computeWaterFlows(p: {
  cycle: number;
  scenario: ScenarioPreset;
  policy: WaterPolicy;
  grossCoolingLph: number;
  coolingThrottle: number;
  vaporatorEfficiency: number;
  /** Real-weather multipliers (REPLAY/HYBRID). Omitted in SIMULATED mode, where the maths below is unchanged. */
  weather?: WaterForcing;
}): WaterFlows {
  const { cycle, scenario, policy, grossCoolingLph, coolingThrottle, vaporatorEfficiency, weather } = p;
  const stormEff = scenario === 'coriolis_storm' ? 0.74 : 1.0;
  const droughtEff = scenario === 'drought' ? vaporatorEfficiency : 1.0;
  let vaporatorsLph = BASE_VAPORATOR_LPH * (policy.vaporatorBoostPct / 100) * stormEff * droughtEff;
  if (weather) vaporatorsLph *= weather.vaporatorFactor;

  const populationDrawLph = BASE_POPULATION_LPH * (policy.rationLevelPct / 100);
  const stillsuitReclaimLph = populationDrawLph * (policy.stillsuitReclaimPct / 100);
  const harvesterCoolingDrawLph =
    grossCoolingLph * clamp(coolingThrottle, 0, 1) * (1 - policy.coolingRecyclePct / 100);

  // Drought adds cistern seepage and surface evaporation on top of the baseline loss.
  let evaporationLossLph =
    scenario === 'drought'
      ? 760
      : scenario === 'coriolis_storm'
        ? 92
        : 34 + Math.sin(cycle * 0.3) * 4;
  if (weather) evaporationLossLph *= weather.evaporationFactor;

  let inflowLph = vaporatorsLph + stillsuitReclaimLph;
  if (weather) inflowLph += weather.rainfallLph;
  const outflowLph = harvesterCoolingDrawLph + populationDrawLph + evaporationLossLph;
  return {
    vaporatorsLph,
    stillsuitReclaimLph,
    harvesterCoolingDrawLph,
    populationDrawLph,
    evaporationLossLph,
    ...(weather ? { rainfallLph: weather.rainfallLph } : {}),
    inflowLph,
    outflowLph,
    netBalanceLph: inflowLph - outflowLph,
  };
}

export function optimizedPolicyFor(policy: WaterPolicy): WaterPolicy {
  return {
    rationLevelPct: Math.min(policy.rationLevelPct, 88),
    stillsuitReclaimPct: Math.max(policy.stillsuitReclaimPct, 92),
    vaporatorBoostPct: Math.max(policy.vaporatorBoostPct, 100),
    coolingRecyclePct: Math.max(policy.coolingRecyclePct, 88),
  };
}

const FORECAST_DAYS = [0, 0.25, 0.5, 1, 1.5, 2, 3, 4, 5, 7, 10, 14];

/**
 * Three projected reserve curves from the *same* mass-balance used by the live model:
 *  - current policy, current conditions
 *  - optimised policy (never worse than current by construction)
 *  - storm branch (a Coriolis storm hitting from now on; equals current if one is already active)
 * Curves are clamped to [0, capacity]; `emptyAtDay` states when each would run dry.
 */
export function buildWaterForecast(p: {
  cycle: number;
  scenario: ScenarioPreset;
  currentReserveL: number;
  totalCapacityL: number;
  policy: WaterPolicy;
  grossCoolingLph: number;
  coolingThrottle: number;
  vaporatorEfficiency: number;
  /** Persistence assumption: the current weather factors are held constant over the whole horizon. */
  weather?: WaterForcing;
}): WaterForecast {
  const base = {
    cycle: p.cycle,
    grossCoolingLph: p.grossCoolingLph,
    coolingThrottle: p.coolingThrottle,
    vaporatorEfficiency: p.vaporatorEfficiency,
    ...(p.weather ? { weather: p.weather } : {}),
  };
  const optimizedPolicy = optimizedPolicyFor(p.policy);
  const current = computeWaterFlows({ ...base, scenario: p.scenario, policy: p.policy });
  const optimized = computeWaterFlows({ ...base, scenario: p.scenario, policy: optimizedPolicy });
  const storm = computeWaterFlows({
    ...base,
    scenario: p.scenario === 'drought' ? 'drought' : 'coriolis_storm',
    policy: p.policy,
  });

  const project = (netLph: number, day: number) =>
    Math.round(clamp(p.currentReserveL + netLph * 24 * day, 0, p.totalCapacityL));
  const emptyAt = (netLph: number): number | null => {
    if (netLph >= 0 || p.currentReserveL <= 0) return netLph < 0 ? 0 : null;
    const day = p.currentReserveL / (-netLph * 24);
    return day <= FORECAST_DAYS[FORECAST_DAYS.length - 1] ? r1(day * 10) / 10 : null;
  };

  return {
    points: FORECAST_DAYS.map((day) => ({
      day,
      currentPolicyL: project(current.netBalanceLph, day),
      optimizedPolicyL: project(optimized.netBalanceLph, day),
      stormScenarioL: project(storm.netBalanceLph, day),
    })),
    emptyAtDay: {
      current: emptyAt(current.netBalanceLph),
      optimized: emptyAt(optimized.netBalanceLph),
      storm: emptyAt(storm.netBalanceLph),
    },
    horizonDays: FORECAST_DAYS[FORECAST_DAYS.length - 1],
    optimizedPolicy,
  };
}

export function updateWaterIntelligence(params: {
  cycle: number;
  scenario: ScenarioPreset;
  reservoirs: WaterReservoir[];
  policy: WaterPolicy;
  zones: SpiceZone[];
  harvesters: HarvesterUnit[];
  history: Array<{ cycle: string; reservePct: number; netLph: number }>;
  sites: WaterSite[];
  allocation: WaterAllocation;
  /** 0..1 share of cooling demand the allocation actually grants. */
  coolingThrottle?: number;
  vaporatorEfficiency?: number;
  weather?: WaterForcing;
  /** Litres delivered to the cisterns this tick (e.g. a tanker unloading). */
  suppliedL?: number;
  /** false = recompute flows/forecast for the current instant without advancing the reservoirs. */
  advance?: boolean;
}): WaterState {
  const {
    cycle,
    scenario,
    reservoirs,
    policy,
    zones,
    harvesters,
    history,
    sites,
    allocation,
    coolingThrottle = 1,
    vaporatorEfficiency = 1,
    weather,
    suppliedL = 0,
    advance = true,
  } = params;

  const grossCoolingLph = grossCoolingDemandLph(harvesters, zones);
  const flows = computeWaterFlows({
    cycle,
    scenario,
    policy,
    grossCoolingLph,
    coolingThrottle,
    vaporatorEfficiency,
    ...(weather ? { weather } : {}),
  });

  const totalCapacityL = reservoirs.reduce((s, r) => s + r.capacityL, 0);
  const totalBefore = reservoirs.reduce((s, r) => s + r.currentL, 0);
  const netL = advance ? flows.netBalanceLph * WATER_TICK_HOURS + suppliedL : 0;
  const headroomTotal = totalCapacityL - totalBefore;

  const updatedReservoirs: WaterReservoir[] = reservoirs.map((res) => {
    // Gains fill the emptiest basins first (by headroom); losses draw down in proportion to level.
    const share =
      netL >= 0
        ? headroomTotal > 0
          ? (res.capacityL - res.currentL) / headroomTotal
          : 1 / reservoirs.length
        : totalBefore > 0
          ? res.currentL / totalBefore
          : 1 / reservoirs.length;
    const nextL = clamp(res.currentL + netL * share, 0, res.capacityL);
    return {
      ...res,
      currentL: Math.round(nextL),
      tempC: advance ? r1(res.tempC + (scenario === 'coriolis_storm' ? 0.08 : -0.02)) : res.tempC,
    };
  });

  const totalReserveL = updatedReservoirs.reduce((s, r) => s + r.currentL, 0);
  const reservePct = r1((totalReserveL / totalCapacityL) * 100);
  const daysRemaining =
    flows.netBalanceLph >= 0 ? 99.9 : r1(Math.max(0, totalReserveL / (Math.abs(flows.netBalanceLph) * 24)));

  return {
    totalReserveL,
    totalCapacityL,
    reservePct,
    inflowLph: r1(flows.inflowLph),
    outflowLph: r1(flows.outflowLph),
    netBalanceLph: r1(flows.netBalanceLph),
    daysRemaining,
    breakdown: {
      vaporatorsLph: r1(flows.vaporatorsLph),
      stillsuitReclaimLph: r1(flows.stillsuitReclaimLph),
      harvesterCoolingDrawLph: r1(flows.harvesterCoolingDrawLph),
      populationDrawLph: r1(flows.populationDrawLph),
      evaporationLossLph: r1(flows.evaporationLossLph),
      ...(weather ? { rainfallLph: r1(flows.rainfallLph ?? 0) } : {}),
    },
    reservoirs: updatedReservoirs,
    sites,
    policy,
    allocation,
    history: advance
      ? [...history.slice(-19), { cycle: `C-${cycle}`, reservePct, netLph: r1(flows.netBalanceLph) }]
      : history,
    forecast: buildWaterForecast({
      cycle,
      scenario,
      currentReserveL: totalReserveL,
      totalCapacityL,
      policy,
      grossCoolingLph,
      coolingThrottle,
      vaporatorEfficiency,
      ...(weather ? { weather } : {}),
    }),
  };
}
