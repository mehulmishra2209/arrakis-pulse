import type { EnvironmentState } from './environment';
import type { GeoState } from './terrainRelief';

export type ModuleId =
  | 'overview'
  | 'spice'
  | 'sandworm'
  | 'water'
  | 'security'
  | 'pathfinding';

export type ScenarioPreset =
  | 'nominal'
  | 'coriolis_storm'
  | 'harvester_fault'
  | 'siphon_attack'
  | 'worm_incursion'
  | 'drought';

export type EngineId = 'spice' | 'sandworm' | 'water' | 'security' | 'pathfinding' | 'orchestrator';
export type Role = 'viewer' | 'operator' | 'admin';

export interface ScenarioConfig {
  /** Yield drag applied while the coriolis_storm scenario is active (0.05..0.6). */
  stormIntensity: number;
  /** Multiplier on worm agitation and pursuit speed (0.6..2). */
  wormAggression: number;
  /** Vaporator efficiency while the drought scenario is active (0.1..1). */
  vaporatorEfficiency: number;
  /** Zone the worm_incursion scenario drives a Shai-Hulud toward. */
  incursionZoneId: string;
}

export type ThreatLevel = 'NOMINAL' | 'ELEVATED' | 'HIGH' | 'CRITICAL';

export interface SpiceZone {
  id: string;
  name: string;
  sector: string;
  x: number; // normalized 0..100 map coordinate
  y: number; // normalized 0..100 map coordinate
  richness: number; // 0..1
  baseYieldPerHarvester: number; // kg/hr
  seismicSensitivity: number; // multiplier 0.5..2.2
  distanceKm: number;
  coolingWaterPerHarvester: number; // L/hr
  maxHarvesters: number;
  currentHarvesters: number;
  status: 'ACTIVE' | 'STANDBY' | 'HAZARD_LOCK';
  /** Spice extracted and waiting in the field buffer for a hauler pickup. */
  stockKg: number;
  /**
   * GROSS GENERATED OUTPUT (kg, SIMULATED), not physically extracted or stored spice. It accumulates the model's output every tick,
   * including output that did not fit in a full field buffer, so it can exceed what was actually stored, loaded or delivered.
   * Use `stockKg`, cargo and `economy.deliveredKgTotal` for physical quantities. Known accounting limitation: docs/SPICE_INTEGRATION.md.
   */
  extractedTotalKg: number;
  /** Product of every modifier acting on this zone this tick (0..1). */
  efficiency: number;
  /** What is currently holding this zone below nominal output. */
  limiters: Array<'WATER' | 'HAZARD' | 'STORM' | 'TRANSPORT' | 'LOCK' | 'FAULT'>;
  /** Live output after every modifier (kg/hr). */
  liveYieldKgHr: number;
}

export interface OptimizationInput {
  zones: SpiceZone[];
  totalHarvesters: number;
  waterBudgetLph: number;
  maxRiskCeiling: number; // 0..100 aggregate risk units
  stormDrag: number; // 0..0.6 yield reduction
}

export interface ZoneAllocation {
  zoneId: string;
  zoneName: string;
  sector: string;
  currentHarvesters: number;
  optimalHarvesters: number;
  projectedYieldKgHr: number;
  riskContribution: number;
  waterUsedLph: number;
  marginalEfficiency: number;
}

export interface FrontierPoint {
  riskCeiling: number;
  maxYieldKgHr: number;
  waterUsedLph: number;
  harvestersUsed: number;
}

export interface OptimizationResult {
  allocations: ZoneAllocation[];
  currentTotalYieldKgHr: number;
  optimalTotalYieldKgHr: number;
  yieldGainPct: number;
  currentRiskScore: number;
  optimalRiskScore: number;
  optimalWaterUsedLph: number;
  harvestersDeployed: number;
  frontier: FrontierPoint[];
}

export interface HarvesterUnit {
  id: string;
  callsign: string;
  zoneId: string;
  x: number;
  y: number;
  vibrationDb: number;
  integrityPct: number;
  spiceLoadKg: number;
  state: 'HARVESTING' | 'RECALLING' | 'FAULT' | 'IDLE';
  /** True when the unit was parked by an operator or hazard lock rather than by a fault. */
  parkedBy?: 'OPERATOR' | 'HAZARD_LOCK' | null;
}

export interface SeismicSensor {
  id: string;
  label: string;
  sector: string;
  x: number;
  y: number;
  rmsVibration: number; // 0..100
  dominantHz: number;
  bearingDeg: number;
  status: 'ONLINE' | 'ALERT' | 'INTERFERENCE';
  history: number[]; // last 24 readings
}

export interface SandwormEntity {
  id: string;
  designation: string;
  x: number;
  y: number;
  headingDeg: number;
  speedKmh: number;
  depthM: number;
  agitation: number; // 0..100
  targetZoneId: string | null;
}

export interface SandwormPrediction {
  threatIndex: number; // 0..100
  threatLevel: ThreatLevel;
  breachProbabilityPct: number; // 0..100
  estimatedEtaSec: number | null;
  triangulatedBearingDeg: number;
  triangulatedSector: string;
  harmonicResonanceFactor: number;
  thumperActive: boolean;
  thumperLocation: { x: number; y: number } | null;
  forecastTimeline: Array<{ offsetMin: number; riskPct: number; baselinePct: number }>;
  worms: SandwormEntity[];
  sensors: SeismicSensor[];
}

export interface WaterReservoir {
  id: string;
  name: string;
  capacityL: number;
  currentL: number;
  tempC: number;
  purityPct: number;
}

export interface WaterSite {
  id: string;
  name: string;
  x: number;
  y: number;
  /** Collected water waiting for a tanker pickup. */
  cacheL: number;
  cacheCapacityL: number;
  productionLph: number;
}

export type WaterMode = 'NORMAL' | 'CONSERVE' | 'EMERGENCY';

export interface WaterAllocation {
  mode: WaterMode;
  /** Operator override; null = automatic. */
  override: WaterMode | null;
  /** 0..1 share of the nominal cooling budget the reservoir can currently support. */
  availabilityFactor: number;
  coolingBudgetLph: number;
  coolingDemandLph: number;
  coolingGrantedLph: number;
  /** granted / demand, 0..1. Multiplies spice output. */
  throttle: number;
  populationLph: number;
  reason: string;
}

export interface WaterPolicy {
  rationLevelPct: number; // 50..120
  stillsuitReclaimPct: number; // 70..96
  vaporatorBoostPct: number; // 60..130
  coolingRecyclePct: number; // 50..95
}

export interface WaterForecastPoint {
  day: number;
  /** Projected reserve in litres, clamped to [0, capacity]. Use WaterForecast.emptyAtDay for when depletion occurs. */
  currentPolicyL: number;
  optimizedPolicyL: number;
  stormScenarioL: number;
}

export interface WaterForecast {
  points: WaterForecastPoint[];
  /** First day (fractional) each projection reaches zero, or null if it never does within the horizon. */
  emptyAtDay: { current: number | null; optimized: number | null; storm: number | null };
  horizonDays: number;
  optimizedPolicy: WaterPolicy;
}

export interface WaterState {
  totalReserveL: number;
  totalCapacityL: number;
  reservePct: number;
  inflowLph: number;
  outflowLph: number;
  netBalanceLph: number;
  daysRemaining: number;
  breakdown: {
    vaporatorsLph: number;
    stillsuitReclaimLph: number;
    harvesterCoolingDrawLph: number;
    populationDrawLph: number;
    evaporationLossLph: number;
    /** Only present while a REPLAY/HYBRID environment is active. */
    rainfallLph?: number;
  };
  reservoirs: WaterReservoir[];
  sites: WaterSite[];
  policy: WaterPolicy;
  allocation: WaterAllocation;
  history: Array<{ cycle: string; reservePct: number; netLph: number }>;
  forecast: WaterForecast;
}

export type TransactionStatus = 'VERIFIED' | 'FLAGGED' | 'TAMPERED';

export interface SpiceTransaction {
  index: number;
  id: string;
  timestamp: string;
  cycle: number;
  sourceSietch: string;
  destinationGuild: string;
  commodity: 'MELANGE_RAW' | 'MELANGE_REFINED' | 'WATER_CREDIT' | 'EQUIPMENT_PARTS' | 'OPERATION_LOG';
  /** TRADE = commodity transfer scored for fraud; OPERATION = audit record of a system decision. */
  kind: 'TRADE' | 'OPERATION';
  category: string;
  detail: string;
  /** Sequence number of the bus event that caused this record (0 for seed data). */
  refSeq: number;
  quantityKg: number;
  unitPriceSolaris: number;
  authorizedRoute: boolean;
  prevHash: string;
  blockHash: string;
  signature: string;
  status: TransactionStatus;
  anomalyScore: number; // 0..100
  anomalyReasons: string[];
}

export interface LedgerAuditSummary {
  totalTransactions: number;
  verifiedCount: number;
  flaggedCount: number;
  tamperedCount: number;
  chainIntact: boolean;
  brokenAtIndex: number | null;
  integrityScorePct: number;
  lastAuditTimestamp: string;
  /** Hash of the newest block, and whether it matches the out-of-band anchor held by the security engine. */
  headHash: string;
  anchorOk: boolean;
  signatureFailures: number;
}

export type TerrainType =
  | 'firm_sand'
  | 'rock_outcrop'
  | 'dune_ridge'
  | 'drum_sand'
  | 'coriolis_storm'
  | 'worm_zone';

export interface GridPoint {
  x: number;
  y: number;
}

export type PathAlgorithm = 'astar_risk' | 'dijkstra' | 'shortest';

export interface PathfindingOptions {
  algorithm: PathAlgorithm;
  wormRiskWeight: number; // 0..5
  waterWeight: number; // 0..3
}

export interface PathfindingResult {
  algorithm: PathAlgorithm;
  found: boolean;
  path: GridPoint[];
  explored: GridPoint[];
  totalSteps: number;
  distanceKm: number;
  estimatedWaterL: number;
  cumulativeWormRisk: number;
  hazardCellsCrossed: number;
  computeTimeMs: number;
  /** Only present when real relief is active: climb and descent along the route (metres, cell-mean heights). */
  ascentM?: number;
  descentM?: number;
  baselineComparison: {
    shortestDistanceKm: number;
    shortestWormRisk: number;
    riskReductionPct: number;
  };
}

export interface TacticalAlert {
  id: string;
  /** Stable key so a persistent condition raises one alert, not one per tick. */
  key: string;
  timestamp: string;
  tick: number;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  module: ModuleId;
  title: string;
  detail: string;
  acknowledged: boolean;
  /** Bus event that raised the alert. */
  eventSeq: number | null;
}

// ---------------------------------------------------------------------------
// Hazard (sandworm) engine shared state
// ---------------------------------------------------------------------------

export type ExposureBand = 'CLEAR' | 'WATCH' | 'DANGER' | 'CRITICAL';

export interface ZoneExposure {
  zoneId: string;
  band: ExposureBand;
  nearestWormId: string | null;
  distance: number;
  /** Multiplier on extraction efficiency (1 = unaffected). */
  efficiencyFactor: number;
}

export interface HazardLock {
  zoneId: string;
  sinceTick: number;
  reason: 'WORM_PROXIMITY' | 'OPERATOR';
  manual: boolean;
  clearTicks: number;
}

export interface HazardState {
  zoneExposure: ZoneExposure[];
  locks: HazardLock[];
  forcedTargetZoneId: string | null;
  /** Cheap fingerprint of worm grid cells, used to publish HAZARD_FIELD_UPDATED only on real change. */
  fieldSignature: string;
  /** Threat level last announced on the bus (debounced so a boundary value cannot flap). */
  reportedLevel: ThreatLevel;
  /** Real-weather atmosphere indices. Present ONLY while a stored dataset drives the environment (absent in SIMULATED). */
  atmosphere?: AtmosphereState;
}

export type AtmosphereLevel = 'NORMAL' | 'ELEVATED' | 'HIGH' | 'SEVERE';

export interface AtmosphereState {
  level: AtmosphereLevel;
  /** 0..1, from gusts and dryness of the active dataset. */
  dustPotential: number;
  /** 0..1, from air temperature of the active dataset. */
  heatStress: number;
  /** Extra seismic-sensor RMS from sustained wind. */
  windNoiseRms: number;
  sensorInterference: boolean;
  datasetTime: string;
}

// ---------------------------------------------------------------------------
// Fleet / pathfinding engine shared state
// ---------------------------------------------------------------------------

export type FleetUnitState =
  | 'IDLE'
  | 'ENROUTE'
  | 'LOADING'
  | 'RETURNING'
  | 'HELD'
  | 'REPAIR';

export interface FleetMission {
  id: string;
  kind: 'SPICE_HAUL' | 'WATER_RESUPPLY';
  targetId: string;
  targetName: string;
  target: GridPoint;
  phase: 'OUTBOUND' | 'INBOUND' | 'ABORTED';
  priority: number;
  expectedLoad: number;
  startedTick: number;
}

export interface FleetUnit {
  id: string;
  callsign: string;
  kind: 'HAULER' | 'TANKER';
  state: FleetUnitState;
  pos: GridPoint;
  home: GridPoint;
  mission: FleetMission | null;
  /** Remaining waypoints to the current destination, excluding the cell the unit occupies. */
  path: GridPoint[];
  routeRisk: number;
  routeDistanceKm: number;
  routeWaterL: number;
  routeMaxCellRisk: number;
  /** Only while real relief is active: climb along the remaining route, metres (a simulated route over derived heights). */
  routeAscentM?: number;
  replans: number;
  cargoKg: number;
  cargoL: number;
  capacityKg: number;
  capacityL: number;
  integrityPct: number;
  holdReason: string | null;
  holdTicks: number;
  repairTicks: number;
  /** Operator hold: unit will not move or be dispatched until released. */
  operatorHold: boolean;
}

export interface FleetState {
  units: FleetUnit[];
  depot: { id: string; name: string; x: number; y: number; cell: GridPoint };
  autoDispatch: boolean;
  /** True while the security engine has frozen dispatch because the ledger failed verification. */
  suspendedBySecurity: boolean;
  routeAlgorithm: PathAlgorithm;
  wormRiskWeight: number;
  waterWeight: number;
  totalReplans: number;
  completedMissions: number;
  abortedMissions: number;
}

// ---------------------------------------------------------------------------
// Economy & predictive analytics (spice engine)
// ---------------------------------------------------------------------------

export interface SpiceEconomy {
  priceSolaris: number;
  scarcityIndex: number;
  deliveredKgTotal: number;
  revenueSolarisTotal: number;
  fieldBufferKg: number;
  fieldBufferCapKg: number;
  /** True while the ledger fails verification: deliveries are received but their revenue is escrowed. */
  settlementHold: boolean;
  /** Revenue (Sol) received during a settlement hold and not yet booked. */
  escrowSolaris: number;
  /** Fraction of potential output actually realised this tick (0..1). */
  productionEfficiency: number;
  potentialYieldKgHr: number;
  /** Per-limiter share of lost output, to explain *why* production is below potential. */
  limiterLossKgHr: { water: number; hazard: number; storm: number; transport: number; lock: number; fault: number };
}

export interface YieldForecastPoint {
  tickOffset: number;
  expectedKgHr: number;
  lowKgHr: number;
  highKgHr: number;
  waterFactor: number;
  hazardLoss: number;
}

// ---------------------------------------------------------------------------
// Event bus records
// ---------------------------------------------------------------------------

export interface EventRecord {
  seq: number;
  tick: number;
  type: string;
  source: EngineId;
  /** Engines that handled this event. */
  consumedBy: EngineId[];
  causedBy: number | null;
  depth: number;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  summary: string;
}

export interface BusStats {
  published: number;
  delivered: number;
  rejected: number;
  loopGuardDrops: number;
  maxDepthSeen: number;
  perEngine: Record<EngineId, { published: number; consumed: number }>;
}

export interface EngineHealth {
  engine: EngineId;
  status: 'NOMINAL' | 'DEGRADED' | 'CRITICAL';
  note: string;
}

export interface DashboardMetrics {
  systemHealthPct: number;
  activeMissions: number;
  unacknowledgedCritical: number;
  engineHealth: EngineHealth[];
}

export interface SimClock {
  tick: number;
  /** Simulated minutes advanced per tick. */
  minutesPerTick: number;
  /** Real-time milliseconds between ticks at the current speed. */
  tickIntervalMs: number;
  baseIntervalMs: number;
}

export interface SimulationState {
  schemaVersion: number;
  /** Server-assigned monotonic revision and process epoch; present on API snapshots only. Lets clients drop stale responses. */
  rev?: number;
  epoch?: string;
  cycle: number;
  sol: number;
  timestamp: string;
  clock: SimClock;
  scenario: ScenarioPreset;
  scenarioConfig: ScenarioConfig;
  running: boolean;
  speedMultiplier: 1 | 2 | 4;
  spiceReserveKg: number;
  spiceYieldKgHr: number;
  autopilot: boolean;
  lastRebalanceTick: number;
  zones: SpiceZone[];
  harvesters: HarvesterUnit[];
  /** Operator-set targets. The effective values after hazard/storm adjustment are in `optimizationEffective`. */
  optimizationConfig: {
    totalHarvesters: number;
    waterBudgetLph: number;
    maxRiskCeiling: number;
    stormDrag: number;
  };
  optimizationEffective: {
    waterBudgetLph: number;
    maxRiskCeiling: number;
    stormDrag: number;
  };
  optimization: OptimizationResult;
  economy: SpiceEconomy;
  yieldForecast: YieldForecastPoint[];
  sandworm: SandwormPrediction;
  hazard: HazardState;
  water: WaterState;
  terrain: TerrainType[][];
  /** Extra worm risk per grid cell (row-major, GRID_COLS x GRID_ROWS), derived from live worm positions. */
  cellRisk: number[];
  stormCells: GridPoint[];
  fleet: FleetState;
  /** Full chain on the server; API snapshots carry only the most recent window (see ledgerTotal). */
  transactions: SpiceTransaction[];
  ledgerTotal: number;
  audit: LedgerAuditSummary;
  /** Newest block hash recorded out-of-band by the security engine; a rewritten or truncated chain no longer matches it. */
  ledgerAnchor: { index: number; hash: string } | null;
  /** Absent in the default SIMULATED mode (so simulated state is byte-identical to the baseline). Owned by the orchestrator. */
  environment?: EnvironmentState;
  /** Real-terrain relief layers. Present ONLY while a stored terrain dataset is active (absent in SIMULATED). */
  geo?: GeoState;
  alerts: TacticalAlert[];
  events: EventRecord[];
  bus: BusStats;
  metrics: DashboardMetrics;
  telemetryHistory: Array<{
    cycle: number;
    spiceYield: number;
    spiceReserveKg: number;
    netWaterLph: number;
    wormThreat: number;
    waterPct: number;
    anomalyIndex: number;
    fleetActive: number;
    efficiency: number;
  }>;
}
