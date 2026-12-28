import type {
  FrontierPoint,
  OptimizationInput,
  OptimizationResult,
  SpiceZone,
  ZoneAllocation,
} from './types';

/**
 * Computes diminishing marginal yield as harvester density increases in a zone.
 * Saturation factor models plume congestion & sand displacement.
 */
export function zoneYield(zone: SpiceZone, harvesters: number, stormDrag: number): number {
  if (harvesters <= 0 || zone.status === 'HAZARD_LOCK') return 0;
  const effectiveDensity = Math.pow(harvesters, 0.84);
  const distanceEfficiency = Math.max(0.68, 1 - zone.distanceKm * 0.0045);
  return (
    zone.baseYieldPerHarvester *
    zone.richness *
    effectiveDensity *
    distanceEfficiency *
    (1 - stormDrag)
  );
}

/**
 * Super-linear seismic risk model: harmonic synchronization amplifies worm attraction.
 */
export function zoneRisk(zone: SpiceZone, harvesters: number, stormDrag: number): number {
  if (harvesters <= 0) return 0;
  const acousticAmplification = Math.pow(harvesters, 1.32);
  const stormNoise = 1 + stormDrag * 0.65;
  return 4.2 * zone.seismicSensitivity * acousticAmplification * stormNoise;
}

function solveForConstraints(
  zones: SpiceZone[],
  totalHarvesters: number,
  waterBudgetLph: number,
  maxRiskCeiling: number,
  stormDrag: number,
): number[] {
  const counts = zones.map(() => 0);
  let remainingHarvesters = Math.max(0, Math.floor(totalHarvesters));
  let usedWater = 0;
  let usedRisk = 0;

  // Greedy marginal-utility allocation over concave yield & convex risk
  while (remainingHarvesters > 0) {
    let bestIdx = -1;
    let bestScore = -Infinity;

    for (let i = 0; i < zones.length; i++) {
      const zone = zones[i];
      if (zone.status === 'HAZARD_LOCK') continue;
      if (counts[i] >= zone.maxHarvesters) continue;

      const nextCount = counts[i] + 1;
      const deltaWater = zone.coolingWaterPerHarvester;
      const deltaRisk =
        zoneRisk(zone, nextCount, stormDrag) - zoneRisk(zone, counts[i], stormDrag);

      if (usedWater + deltaWater > waterBudgetLph + 1e-6) continue;
      if (usedRisk + deltaRisk > maxRiskCeiling + 1e-6) continue;

      const deltaYield =
        zoneYield(zone, nextCount, stormDrag) - zoneYield(zone, counts[i], stormDrag);
      // Score balances spice output against resource & seismic cost
      const resourceDenominator = 1 + deltaRisk * 0.14 + (deltaWater / 300) * 0.18;
      const score = deltaYield / resourceDenominator;

      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx === -1 || bestScore <= 0) break;

    const prevCount = counts[bestIdx];
    const nextCount = prevCount + 1;
    usedWater += zones[bestIdx].coolingWaterPerHarvester;
    usedRisk +=
      zoneRisk(zones[bestIdx], nextCount, stormDrag) -
      zoneRisk(zones[bestIdx], prevCount, stormDrag);
    counts[bestIdx] = nextCount;
    remainingHarvesters--;
  }

  return counts;
}

export function optimizeSpiceExtraction(input: OptimizationInput): OptimizationResult {
  const { zones, totalHarvesters, waterBudgetLph, maxRiskCeiling, stormDrag } = input;

  const optimalCounts = solveForConstraints(
    zones,
    totalHarvesters,
    waterBudgetLph,
    maxRiskCeiling,
    stormDrag,
  );

  let currentTotalYield = 0;
  let optimalTotalYield = 0;
  let currentRisk = 0;
  let optimalRisk = 0;
  let optimalWater = 0;
  let harvestersDeployed = 0;

  const allocations: ZoneAllocation[] = zones.map((zone, idx) => {
    const optCount = optimalCounts[idx];
    const curYield = zoneYield(zone, zone.currentHarvesters, stormDrag);
    const optYield = zoneYield(zone, optCount, stormDrag);
    const curZoneRisk = zoneRisk(zone, zone.currentHarvesters, stormDrag);
    const optZoneRisk = zoneRisk(zone, optCount, stormDrag);
    const waterUsed = optCount * zone.coolingWaterPerHarvester;

    currentTotalYield += curYield;
    optimalTotalYield += optYield;
    currentRisk += curZoneRisk;
    optimalRisk += optZoneRisk;
    optimalWater += waterUsed;
    harvestersDeployed += optCount;

    const nextMarginalYield =
      optCount < zone.maxHarvesters
        ? zoneYield(zone, optCount + 1, stormDrag) - optYield
        : 0;

    return {
      zoneId: zone.id,
      zoneName: zone.name,
      sector: zone.sector,
      currentHarvesters: zone.currentHarvesters,
      optimalHarvesters: optCount,
      projectedYieldKgHr: Math.round(optYield * 10) / 10,
      riskContribution: Math.round(optZoneRisk * 10) / 10,
      waterUsedLph: Math.round(waterUsed),
      marginalEfficiency: Math.round(nextMarginalYield * 10) / 10,
    };
  });

  // Compute Pareto yield-vs-risk frontier across risk ceilings
  const frontierCeilings = [20, 35, 50, 65, 80, 95, 110];
  const frontier: FrontierPoint[] = frontierCeilings.map((ceiling) => {
    const counts = solveForConstraints(
      zones,
      totalHarvesters,
      waterBudgetLph,
      ceiling,
      stormDrag,
    );
    let yld = 0;
    let wtr = 0;
    let harv = 0;
    counts.forEach((c, i) => {
      yld += zoneYield(zones[i], c, stormDrag);
      wtr += c * zones[i].coolingWaterPerHarvester;
      harv += c;
    });
    return {
      riskCeiling: ceiling,
      maxYieldKgHr: Math.round(yld * 10) / 10,
      waterUsedLph: Math.round(wtr),
      harvestersUsed: harv,
    };
  });

  const yieldGainPct =
    currentTotalYield > 0
      ? ((optimalTotalYield - currentTotalYield) / currentTotalYield) * 100
      : 0;

  return {
    allocations,
    currentTotalYieldKgHr: Math.round(currentTotalYield * 10) / 10,
    optimalTotalYieldKgHr: Math.round(optimalTotalYield * 10) / 10,
    yieldGainPct: Math.round(yieldGainPct * 10) / 10,
    currentRiskScore: Math.round(currentRisk * 10) / 10,
    optimalRiskScore: Math.round(optimalRisk * 10) / 10,
    optimalWaterUsedLph: Math.round(optimalWater),
    harvestersDeployed,
    frontier,
  };
}
