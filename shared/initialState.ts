import type { Signer } from './crypto';
import { GRID_CELLS, SCHEMA_VERSION, simTimestamp, TICK_MINUTES } from './context';
import { emptyBusStats } from './events';
import { createInitialDesertGrid, mapToGrid } from './pathfinder';
import { appendRecord, auditAndScoreLedger } from './securityLedger';
import { updateSandwormPrediction } from './sandwormModel';
import { optimizeSpiceExtraction, zoneYield } from './spiceOptimizer';
import { grossCoolingDemandLph, updateWaterIntelligence } from './waterModel';
import type {
  FleetUnit,
  HarvesterUnit,
  SandwormEntity,
  SeismicSensor,
  SimulationState,
  SpiceTransaction,
  SpiceZone,
  WaterAllocation,
  WaterPolicy,
  WaterReservoir,
  WaterSite,
} from './types';

export const BASE_TICK_MS = 2000;
export const DEPOT_MAP = { x: 10, y: 46 };

export function initialZones(): SpiceZone[] {
  const base = {
    stockKg: 0,
    extractedTotalKg: 0,
    efficiency: 1,
    limiters: [] as SpiceZone['limiters'],
    liveYieldKgHr: 0,
  };
  return [
    { id: 'zone-alpha', name: 'Habbanya Ridge Plume', sector: 'SEC-N1', x: 24, y: 26, richness: 0.94, baseYieldPerHarvester: 148, seismicSensitivity: 1.05, distanceKm: 18, coolingWaterPerHarvester: 44, maxHarvesters: 5, currentHarvesters: 2, status: 'ACTIVE', ...base, stockKg: 180 },
    { id: 'zone-beta', name: 'Cielago North Basin', sector: 'SEC-E3', x: 68, y: 34, richness: 0.88, baseYieldPerHarvester: 136, seismicSensitivity: 1.38, distanceKm: 28, coolingWaterPerHarvester: 52, maxHarvesters: 4, currentHarvesters: 3, status: 'ACTIVE', ...base, stockKg: 240 },
    { id: 'zone-gamma', name: 'Bled el-Erk Deep', sector: 'SEC-S2', x: 52, y: 72, richness: 0.98, baseYieldPerHarvester: 162, seismicSensitivity: 1.75, distanceKm: 41, coolingWaterPerHarvester: 60, maxHarvesters: 4, currentHarvesters: 2, status: 'ACTIVE', ...base, stockKg: 120 },
    { id: 'zone-delta', name: 'Erg Rim Shelf', sector: 'SEC-W4', x: 18, y: 66, richness: 0.72, baseYieldPerHarvester: 112, seismicSensitivity: 0.78, distanceKm: 14, coolingWaterPerHarvester: 36, maxHarvesters: 5, currentHarvesters: 1, status: 'ACTIVE', ...base, stockKg: 60 },
    { id: 'zone-epsilon', name: 'False Wall Sink', sector: 'SEC-C5', x: 82, y: 68, richness: 0.81, baseYieldPerHarvester: 128, seismicSensitivity: 1.18, distanceKm: 33, coolingWaterPerHarvester: 48, maxHarvesters: 4, currentHarvesters: 1, status: 'ACTIVE', ...base, stockKg: 90 },
  ];
}

/** Which sietch books a zone's output; used when a delivery is sealed into the ledger. */
export const ZONE_SIETCH: Record<string, string> = {
  'zone-alpha': 'SIETCH-TABR',
  'zone-beta': 'SIETCH-JACURUTU',
  'zone-gamma': 'CAVE-OF-RIDGES',
  'zone-delta': 'SIETCH-UMBU',
  'zone-epsilon': 'SIETCH-TABR',
};

export function buildHarvestersFromZones(zones: SpiceZone[]): HarvesterUnit[] {
  const units: HarvesterUnit[] = [];
  let idx = 1;
  for (const z of zones) {
    for (let i = 0; i < z.currentHarvesters; i++) {
      const angle = (i / Math.max(1, z.currentHarvesters)) * Math.PI * 2;
      const locked = z.status === 'HAZARD_LOCK';
      units.push({
        id: `harv-${idx}`,
        callsign: `CRAWLER-${String(idx).padStart(2, '0')}`,
        zoneId: z.id,
        x: Math.round((z.x + Math.cos(angle) * 3.2) * 10) / 10,
        y: Math.round((z.y + Math.sin(angle) * 3.2) * 10) / 10,
        vibrationDb: locked ? 6 : Math.round(52 + z.seismicSensitivity * 18),
        integrityPct: 96 - (idx % 4) * 2,
        spiceLoadKg: 0,
        state: locked ? 'IDLE' : 'HARVESTING',
        parkedBy: locked ? 'HAZARD_LOCK' : null,
      });
      idx++;
    }
  }
  return units;
}

export function initialSensors(): SeismicSensor[] {
  const pts = [
    { id: 'sens-1', label: 'ARRAY-NORTH', sector: 'SEC-N1', x: 28, y: 18 },
    { id: 'sens-2', label: 'ARRAY-EAST', sector: 'SEC-E3', x: 76, y: 28 },
    { id: 'sens-3', label: 'ARRAY-DEEP', sector: 'SEC-S2', x: 54, y: 80 },
    { id: 'sens-4', label: 'ARRAY-WEST', sector: 'SEC-W4', x: 14, y: 58 },
    { id: 'sens-5', label: 'ARRAY-CENTRAL', sector: 'SEC-C5', x: 48, y: 46 },
    { id: 'sens-6', label: 'ARRAY-RIM', sector: 'SEC-E3', x: 84, y: 74 },
  ];
  return pts.map((p, i) => ({
    ...p,
    rmsVibration: 24 + i * 4,
    dominantHz: 14.2 + i * 1.1,
    bearingDeg: (i * 55 + 20) % 360,
    status: 'ONLINE' as const,
    history: Array.from({ length: 18 }, (_, j) => Math.round((20 + i * 3 + Math.sin(j * 0.5) * 4) * 10) / 10),
  }));
}

export function initialWorms(): SandwormEntity[] {
  return [
    { id: 'worm-shai-1', designation: 'MAKERS-01 (410m)', x: 56, y: 52, headingDeg: 315, speedKmh: 38, depthM: 28, agitation: 44, targetZoneId: 'zone-beta' },
    { id: 'worm-shai-2', designation: 'MAKERS-02 (290m)', x: 38, y: 46, headingDeg: 42, speedKmh: 31, depthM: 35, agitation: 31, targetZoneId: 'zone-gamma' },
  ];
}

/** Outpost cisterns, scaled so that reservoir dynamics are observable on a demo timescale. */
export function initialReservoirs(): WaterReservoir[] {
  return [
    { id: 'res-tabr', name: 'Sietch Tabr Cistern A', capacityL: 6000, currentL: 4560, tempC: 11.4, purityPct: 99.6, },
    { id: 'res-north', name: 'Habbanya Reserve Basin', capacityL: 4000, currentL: 2855, tempC: 12.1, purityPct: 99.1 },
    { id: 'res-deep', name: 'Deep Catchbasin Vault', capacityL: 3000, currentL: 2120, tempC: 10.8, purityPct: 99.8 },
  ];
}

export function initialWaterSites(): WaterSite[] {
  return [
    { id: 'site-ridge', name: 'Ridge Vaporator Array', x: 84, y: 16, cacheL: 1900, cacheCapacityL: 6000, productionLph: 360 },
    { id: 'site-basin', name: 'Dry Basin Windtraps', x: 30, y: 54, cacheL: 1200, cacheCapacityL: 6000, productionLph: 280 },
  ];
}

export function initialWaterPolicy(): WaterPolicy {
  return { rationLevelPct: 95, stillsuitReclaimPct: 86, vaporatorBoostPct: 100, coolingRecyclePct: 76 };
}

export function initialAllocation(budget: number, demand: number): WaterAllocation {
  return {
    mode: 'NORMAL',
    override: null,
    availabilityFactor: 1,
    coolingBudgetLph: budget,
    coolingDemandLph: Math.round(demand * 10) / 10,
    coolingGrantedLph: Math.round(demand * 10) / 10,
    throttle: 1,
    populationLph: 532,
    reason: 'Baseline allocation',
  };
}

export function initialFleet(): FleetUnit[] {
  const depotCell = mapToGrid(DEPOT_MAP.x, DEPOT_MAP.y);
  const unit = (id: string, callsign: string, kind: FleetUnit['kind']): FleetUnit => ({
    id,
    callsign,
    kind,
    state: 'IDLE',
    pos: { ...depotCell },
    home: { ...depotCell },
    mission: null,
    path: [],
    routeRisk: 0,
    routeDistanceKm: 0,
    routeWaterL: 0,
    routeMaxCellRisk: 0,
    replans: 0,
    cargoKg: 0,
    cargoL: 0,
    capacityKg: kind === 'HAULER' ? 520 : 0,
    capacityL: kind === 'TANKER' ? 3000 : 0,
    integrityPct: 100,
    holdReason: null,
    holdTicks: 0,
    repairTicks: 0,
    operatorHold: false,
  });
  return [
    unit('fleet-h1', 'CARRYALL-01', 'HAULER'),
    unit('fleet-h2', 'CARRYALL-02', 'HAULER'),
    unit('fleet-h3', 'CARRYALL-03', 'HAULER'),
    unit('fleet-t1', 'TANKER-01', 'TANKER'),
  ];
}

export function seedLedger(signer: Signer): SpiceTransaction[] {
  const specs: Array<[string, number, string, string, SpiceTransaction['commodity'], number, number]> = [
    ['TX-8841', 101, 'SIETCH-TABR', 'ARRAKEEN-VAULT', 'MELANGE_RAW', 420, 615],
    ['TX-8842', 102, 'SIETCH-TABR', 'CARTHAG-EXCHANGE', 'MELANGE_REFINED', 385, 890],
    ['TX-8843', 103, 'CAVE-OF-RIDGES', 'GUILD-HEIGHLINER', 'MELANGE_REFINED', 460, 910],
    ['TX-8844', 104, 'SIETCH-JACURUTU', 'ARRAKEEN-VAULT', 'MELANGE_RAW', 395, 622],
    ['TX-8845', 105, 'SIETCH-UMBU', 'CARTHAG-EXCHANGE', 'WATER_CREDIT', 410, 540],
    ['TX-8846', 106, 'ARRAKEEN-VAULT', 'GUILD-HEIGHLINER', 'MELANGE_REFINED', 440, 925],
    ['TX-8847', 107, 'SIETCH-TABR', 'ARRAKEEN-VAULT', 'MELANGE_RAW', 412, 618],
    ['TX-8848', 108, 'SIETCH-JACURUTU', 'SMUGGLER-COVE', 'MELANGE_RAW', 980, 410],
  ];
  let chain: SpiceTransaction[] = [];
  for (const [id, cycle, src, dst, commodity, qty, price] of specs) {
    chain = appendRecord(
      chain,
      {
        id,
        timestamp: simTimestamp(cycle),
        cycle,
        sourceSietch: src,
        destinationGuild: dst,
        commodity,
        kind: 'TRADE',
        category: 'SEED_TRADE',
        detail: 'Guild audit baseline manifest',
        refSeq: 0,
        quantityKg: qty,
        unitPriceSolaris: price,
      },
      signer,
    ).chain;
  }
  return chain;
}

export function createInitialSimulationState(signer: Signer): SimulationState {
  const zones = initialZones();
  const harvesters = buildHarvestersFromZones(zones);
  const policy = initialWaterPolicy();
  const cycle = 108;
  const optimizationConfig = {
    totalHarvesters: harvesters.length,
    waterBudgetLph: 480,
    maxRiskCeiling: 68,
    stormDrag: 0.04,
  };
  const optimization = optimizeSpiceExtraction({ zones, ...optimizationConfig });
  const sandworm = updateSandwormPrediction({
    cycle,
    scenario: 'nominal',
    zones,
    harvesters,
    sensors: initialSensors(),
    worms: initialWorms(),
    thumperActive: false,
    thumperLocation: null,
  });
  const demand = grossCoolingDemandLph(harvesters, zones);
  const allocation = initialAllocation(optimizationConfig.waterBudgetLph, demand);
  const water = updateWaterIntelligence({
    cycle,
    scenario: 'nominal',
    reservoirs: initialReservoirs(),
    policy,
    zones,
    harvesters,
    history: [
      { cycle: 'C-103', reservePct: 73.1, netLph: 31 },
      { cycle: 'C-104', reservePct: 73.2, netLph: 28 },
      { cycle: 'C-105', reservePct: 73.2, netLph: 29 },
      { cycle: 'C-106', reservePct: 73.3, netLph: 27 },
      { cycle: 'C-107', reservePct: 73.3, netLph: 26 },
    ],
    sites: initialWaterSites(),
    allocation,
  });
  const ledger = seedLedger(signer);
  const { transactions, audit } = auditAndScoreLedger(ledger, signer, simTimestamp(cycle), null);
  const potential = zones.reduce((s, z) => s + zoneYield(z, z.currentHarvesters, 0.04), 0);

  return {
    schemaVersion: SCHEMA_VERSION,
    cycle,
    sol: 4192,
    timestamp: simTimestamp(cycle),
    clock: { tick: 0, minutesPerTick: TICK_MINUTES, tickIntervalMs: BASE_TICK_MS, baseIntervalMs: BASE_TICK_MS },
    scenario: 'nominal',
    scenarioConfig: {
      stormIntensity: 0.28,
      wormAggression: 1,
      vaporatorEfficiency: 0.25,
      incursionZoneId: 'zone-beta',
    },
    running: false,
    speedMultiplier: 1,
    spiceReserveKg: 14820,
    spiceYieldKgHr: Math.round(potential * 10) / 10,
    autopilot: false,
    lastRebalanceTick: -99,
    zones,
    harvesters,
    optimizationConfig,
    optimizationEffective: {
      waterBudgetLph: optimizationConfig.waterBudgetLph,
      maxRiskCeiling: optimizationConfig.maxRiskCeiling,
      stormDrag: 0.04,
    },
    optimization,
    economy: {
      priceSolaris: 640,
      scarcityIndex: 0,
      deliveredKgTotal: 0,
      revenueSolarisTotal: 0,
      fieldBufferKg: zones.reduce((s, z) => s + z.stockKg, 0),
      fieldBufferCapKg: 1200 * zones.length,
      settlementHold: false,
      escrowSolaris: 0,
      productionEfficiency: 1,
      potentialYieldKgHr: Math.round(potential * 10) / 10,
      limiterLossKgHr: { water: 0, hazard: 0, storm: 0, transport: 0, lock: 0, fault: 0 },
    },
    yieldForecast: [],
    sandworm,
    hazard: { zoneExposure: [], locks: [], forcedTargetZoneId: null, fieldSignature: '', reportedLevel: sandworm.threatLevel },
    water,
    terrain: createInitialDesertGrid(),
    cellRisk: new Array(GRID_CELLS).fill(0),
    stormCells: [],
    fleet: {
      units: initialFleet(),
      depot: { id: 'depot-arrakeen', name: 'Arrakeen Vault', x: DEPOT_MAP.x, y: DEPOT_MAP.y, cell: mapToGrid(DEPOT_MAP.x, DEPOT_MAP.y) },
      autoDispatch: true,
      suspendedBySecurity: false,
      routeAlgorithm: 'astar_risk',
      wormRiskWeight: 2.2,
      waterWeight: 1.0,
      totalReplans: 0,
      completedMissions: 0,
      abortedMissions: 0,
    },
    transactions,
    ledgerTotal: transactions.length,
    audit,
    ledgerAnchor: { index: transactions.length - 1, hash: transactions[transactions.length - 1].blockHash },
    alerts: [],
    events: [],
    bus: emptyBusStats(),
    metrics: { systemHealthPct: 100, activeMissions: 0, unacknowledgedCritical: 0, engineHealth: [] },
    telemetryHistory: [],
  };
}
