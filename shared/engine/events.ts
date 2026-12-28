import type { EngineId, EventRecord, BusStats, ExposureBand, Role, ScenarioConfig, ScenarioPreset, ThreatLevel, WaterMode } from './types';

/**
 * Typed event catalogue for the Arrakis Pulse simulation bus.
 * Every cross-engine interaction in the simulation is one of these events; engines never call
 * each other directly and never write to another engine's slice of state.
 */
export interface EventPayloads {
  // ---- orchestrator -------------------------------------------------------
  CLOCK_TICK: { tick: number };
  SIM_RESET: { reason: string };
  SIM_CONTROL_CHANGED: { running: boolean; speed: number };
  SCENARIO_CHANGED: { scenario: ScenarioPreset; prev: ScenarioPreset; config: ScenarioConfig };
  OPERATOR_ACTION: { role: Role; action: string; detail: string };
  ALERT_ACKNOWLEDGED: { alertId: string; role: Role };
  /** Hybrid data: the environment mode or dataset changed (reason 'mode-change'), or the replay moved to a new hour ('hourly'). */
  /** Real-terrain relief was switched on, off or dropped (hybrid Pathfinding). */
  TERRAIN_SOURCE_CHANGED: { mode: string; datasetId: string; dataKind: string; reason: string };
  /** Relief is on and the relief-blind reference world could not take an operator command the main world accepted (recorded, never silent). */
  REFERENCE_COMMAND_SKIPPED: { command: string; target: string; reason: string };
  ENVIRONMENT_UPDATED: {
    mode: string;
    datasetId: string;
    dataKind: string;
    datasetTime: string;
    reason: string;
  };

  // ---- sandworm / hazard --------------------------------------------------
  /** Hybrid data: the real-weather atmosphere level (dust / heat) crossed a band. Only emitted while a dataset is active. */
  HAZARD_ATMOSPHERE_CHANGED: {
    level: string;
    prev: string;
    dustPotential: number;
    heatStress: number;
    windNoiseRms: number;
    sensorInterference: boolean;
  };
  HAZARD_THREAT_LEVEL_CHANGED: {
    level: ThreatLevel;
    prev: ThreatLevel;
    index: number;
    sector: string;
    breachProbabilityPct: number;
  };
  HAZARD_WORM_APPROACH: {
    wormId: string;
    zoneId: string;
    zoneName: string;
    distance: number;
    etaTicks: number | null;
  };
  HAZARD_ZONE_EXPOSURE_CHANGED: {
    zoneId: string;
    zoneName: string;
    band: ExposureBand;
    prev: ExposureBand;
    distance: number;
    factor: number;
  };
  HAZARD_LOCK_ENGAGED: { zoneId: string; zoneName: string; reason: string; distance: number };
  HAZARD_LOCK_RELEASED: { zoneId: string; zoneName: string; reason: string };
  HAZARD_FIELD_UPDATED: {
    worms: Array<{ id: string; x: number; y: number; agitation: number }>;
    peakCellRisk: number;
  };
  HAZARD_DECOY_CHANGED: { active: boolean; x: number | null; y: number | null };

  // ---- water --------------------------------------------------------------
  WATER_ALLOCATION_CHANGED: {
    mode: WaterMode;
    prev: WaterMode;
    budgetLph: number;
    demandLph: number;
    grantedLph: number;
    throttle: number;
    reason: string;
  };
  WATER_SCARCITY_CONSTRAINT: { throttle: number; prev: number; reason: string };
  WATER_DEMAND_CHANGED: { demandLph: number; prev: number; reason: string };
  WATER_EMERGENCY: { reservePct: number; daysRemaining: number };
  WATER_RECOVERED: { reservePct: number };
  WATER_CARGO_LOADED: { unitId: string; siteId: string; liters: number };
  WATER_RESUPPLIED: { unitId: string; liters: number; reservePct: number };

  // ---- spice --------------------------------------------------------------
  SPICE_BATCH_READY: { zoneId: string; zoneName: string; stockKg: number };
  SPICE_THROUGHPUT_CHANGED: {
    efficiency: number;
    prev: number;
    limiter: string;
    zoneId: string | null;
    reason: string;
  };
  SPICE_ZONE_STATUS_CHANGED: { zoneId: string; zoneName: string; status: string; prev: string; reason: string };
  SPICE_REBALANCED: {
    reason: string;
    harvestersDeployed: number;
    yieldGainPct: number;
    waterNeedLph: number;
    riskScore: number;
  };
  SPICE_CARGO_LOADED: { unitId: string; zoneId: string; kg: number };
  SPICE_DELIVERY_SETTLED: {
    unitId: string;
    zoneId: string;
    zoneName: string;
    kg: number;
    priceSolaris: number;
    revenue: number;
    /** True when revenue was escrowed because the ledger failed verification. */
    escrowed?: boolean;
  };

  // ---- pathfinding / fleet ------------------------------------------------
  FLEET_DISPATCHED: {
    unitId: string;
    missionId: string;
    kind: string;
    targetId: string;
    targetName: string;
    priority: number;
    routeRisk: number;
    distanceKm: number;
  };
  FLEET_ROUTE_UPDATED: {
    unitId: string;
    callsign: string;
    reason: string;
    targetName: string;
    oldRisk: number;
    newRisk: number;
    oldKm: number;
    newKm: number;
  };
  FLEET_UNIT_HELD: { unitId: string; callsign: string; reason: string };
  FLEET_UNIT_RESUMED: { unitId: string; callsign: string };
  FLEET_MISSION_ABORTED: { unitId: string; callsign: string; missionId: string; reason: string; cargoLost: boolean };
  FLEET_UNIT_DAMAGED: { unitId: string; callsign: string; integrityPct: number; reason: string };
  FLEET_ARRIVED_AT_ZONE: { unitId: string; zoneId: string; requestKg: number };
  FLEET_ARRIVED_AT_SITE: { unitId: string; siteId: string; requestL: number };
  FLEET_DELIVERED: {
    unitId: string;
    callsign: string;
    cargo: 'SPICE' | 'WATER';
    amount: number;
    originId: string;
    originName: string;
  };
  TERRAIN_MODIFIED: { cells: number; by: string };

  // ---- security -----------------------------------------------------------
  SECURITY_RECORDED: { txId: string; category: string; refSeq: number };
  SECURITY_ANOMALY_FLAGGED: { txId: string; score: number; reasons: string[] };
  SECURITY_TAMPER_DETECTED: { brokenAtIndex: number | null; signatureFailures: number; anchorOk: boolean };
  SECURITY_INTEGRITY_RESTORED: { verifiedBlocks: number };
}

export type EventType = keyof EventPayloads;

export interface SimEvent<T extends EventType = EventType> {
  seq: number;
  tick: number;
  type: T;
  source: EngineId;
  payload: EventPayloads[T];
  causedBy: number | null;
  depth: number;
  lineage: EventType[];
}

// ---------------------------------------------------------------------------
// Runtime payload validation
// ---------------------------------------------------------------------------

type FieldKind = 'string' | 'number' | 'boolean' | 'array' | 'object';
type Schema = Record<string, FieldKind | `${FieldKind}?`>;

const S = {
  zone: { zoneId: 'string', zoneName: 'string' } as Schema,
};

export const EVENT_SCHEMAS: { [K in EventType]: Schema } = {
  CLOCK_TICK: { tick: 'number' },
  SIM_RESET: { reason: 'string' },
  SIM_CONTROL_CHANGED: { running: 'boolean', speed: 'number' },
  SCENARIO_CHANGED: { scenario: 'string', prev: 'string', config: 'object' },
  OPERATOR_ACTION: { role: 'string', action: 'string', detail: 'string' },
  ALERT_ACKNOWLEDGED: { alertId: 'string', role: 'string' },
  TERRAIN_SOURCE_CHANGED: { mode: 'string', datasetId: 'string', dataKind: 'string', reason: 'string' },
  REFERENCE_COMMAND_SKIPPED: { command: 'string', target: 'string', reason: 'string' },
  ENVIRONMENT_UPDATED: { mode: 'string', datasetId: 'string', dataKind: 'string', datasetTime: 'string', reason: 'string' },
  HAZARD_ATMOSPHERE_CHANGED: { level: 'string', prev: 'string', dustPotential: 'number', heatStress: 'number', windNoiseRms: 'number', sensorInterference: 'boolean' },
  HAZARD_THREAT_LEVEL_CHANGED: { level: 'string', prev: 'string', index: 'number', sector: 'string', breachProbabilityPct: 'number' },
  HAZARD_WORM_APPROACH: { wormId: 'string', ...S.zone, distance: 'number', etaTicks: 'number?' },
  HAZARD_ZONE_EXPOSURE_CHANGED: { ...S.zone, band: 'string', prev: 'string', distance: 'number', factor: 'number' },
  HAZARD_LOCK_ENGAGED: { ...S.zone, reason: 'string', distance: 'number' },
  HAZARD_LOCK_RELEASED: { ...S.zone, reason: 'string' },
  HAZARD_FIELD_UPDATED: { worms: 'array', peakCellRisk: 'number' },
  HAZARD_DECOY_CHANGED: { active: 'boolean', x: 'number?', y: 'number?' },
  WATER_ALLOCATION_CHANGED: { mode: 'string', prev: 'string', budgetLph: 'number', demandLph: 'number', grantedLph: 'number', throttle: 'number', reason: 'string' },
  WATER_SCARCITY_CONSTRAINT: { throttle: 'number', prev: 'number', reason: 'string' },
  WATER_DEMAND_CHANGED: { demandLph: 'number', prev: 'number', reason: 'string' },
  WATER_EMERGENCY: { reservePct: 'number', daysRemaining: 'number' },
  WATER_RECOVERED: { reservePct: 'number' },
  WATER_CARGO_LOADED: { unitId: 'string', siteId: 'string', liters: 'number' },
  WATER_RESUPPLIED: { unitId: 'string', liters: 'number', reservePct: 'number' },
  SPICE_BATCH_READY: { ...S.zone, stockKg: 'number' },
  SPICE_THROUGHPUT_CHANGED: { efficiency: 'number', prev: 'number', limiter: 'string', zoneId: 'string?', reason: 'string' },
  SPICE_ZONE_STATUS_CHANGED: { ...S.zone, status: 'string', prev: 'string', reason: 'string' },
  SPICE_REBALANCED: { reason: 'string', harvestersDeployed: 'number', yieldGainPct: 'number', waterNeedLph: 'number', riskScore: 'number' },
  SPICE_CARGO_LOADED: { unitId: 'string', zoneId: 'string', kg: 'number' },
  SPICE_DELIVERY_SETTLED: { unitId: 'string', zoneId: 'string', zoneName: 'string', kg: 'number', priceSolaris: 'number', revenue: 'number', escrowed: 'boolean?' },
  FLEET_DISPATCHED: { unitId: 'string', missionId: 'string', kind: 'string', targetId: 'string', targetName: 'string', priority: 'number', routeRisk: 'number', distanceKm: 'number' },
  FLEET_ROUTE_UPDATED: { unitId: 'string', callsign: 'string', reason: 'string', targetName: 'string', oldRisk: 'number', newRisk: 'number', oldKm: 'number', newKm: 'number' },
  FLEET_UNIT_HELD: { unitId: 'string', callsign: 'string', reason: 'string' },
  FLEET_UNIT_RESUMED: { unitId: 'string', callsign: 'string' },
  FLEET_MISSION_ABORTED: { unitId: 'string', callsign: 'string', missionId: 'string', reason: 'string', cargoLost: 'boolean' },
  FLEET_UNIT_DAMAGED: { unitId: 'string', callsign: 'string', integrityPct: 'number', reason: 'string' },
  FLEET_ARRIVED_AT_ZONE: { unitId: 'string', zoneId: 'string', requestKg: 'number' },
  FLEET_ARRIVED_AT_SITE: { unitId: 'string', siteId: 'string', requestL: 'number' },
  FLEET_DELIVERED: { unitId: 'string', callsign: 'string', cargo: 'string', amount: 'number', originId: 'string', originName: 'string' },
  TERRAIN_MODIFIED: { cells: 'number', by: 'string' },
  SECURITY_RECORDED: { txId: 'string', category: 'string', refSeq: 'number' },
  SECURITY_ANOMALY_FLAGGED: { txId: 'string', score: 'number', reasons: 'array' },
  SECURITY_TAMPER_DETECTED: { brokenAtIndex: 'number?', signatureFailures: 'number', anchorOk: 'boolean' },
  SECURITY_INTEGRITY_RESTORED: { verifiedBlocks: 'number' },
};

export function validatePayload(type: EventType, payload: unknown): string | null {
  const schema = EVENT_SCHEMAS[type];
  if (!schema) return `unknown event type ${String(type)}`;
  if (typeof payload !== 'object' || payload === null) return 'payload must be an object';
  const rec = payload as Record<string, unknown>;
  for (const [field, spec] of Object.entries(schema)) {
    const optional = spec.endsWith('?');
    const kind = (optional ? spec.slice(0, -1) : spec) as FieldKind;
    const value = rec[field];
    if (value === undefined || value === null) {
      if (!optional) return `missing field "${field}"`;
      continue;
    }
    const ok =
      kind === 'array'
        ? Array.isArray(value)
        : kind === 'object'
          ? typeof value === 'object'
          : kind === 'number'
            ? typeof value === 'number' && Number.isFinite(value)
            : typeof value === kind;
    if (!ok) return `field "${field}" must be ${kind}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Presentation metadata for the cross-engine event feed
// ---------------------------------------------------------------------------

type Severity = EventRecord['severity'];
/** fleet-h3 -> CARRYALL-03, fleet-t1 -> TANKER-01 (ids are stable; callsigns are for people). */
export function unitLabel(id: string): string {
  const m = /^fleet-([ht])(\d+)$/.exec(id);
  return m ? `${m[1] === 'h' ? 'CARRYALL' : 'TANKER'}-${m[2].padStart(2, '0')}` : id;
}
const fx = (n: number, d = 1) => (Math.round(n * 10 ** d) / 10 ** d).toString();

export function describeEvent<T extends EventType>(
  type: T,
  p: EventPayloads[T],
): { severity: Severity; summary: string } {
  const e = p as never as Record<string, any>;
  switch (type) {
    case 'CLOCK_TICK': return { severity: 'INFO', summary: `Tick ${e.tick}` };
    case 'SIM_RESET': return { severity: 'WARNING', summary: `Simulation reset (${e.reason})` };
    case 'SIM_CONTROL_CHANGED': return { severity: 'INFO', summary: e.running ? `Simulation running at ${e.speed}x` : 'Simulation paused' };
    case 'SCENARIO_CHANGED': return { severity: e.scenario === 'nominal' ? 'INFO' : 'WARNING', summary: `Scenario ${e.prev} → ${e.scenario}` };
    case 'OPERATOR_ACTION': return { severity: 'INFO', summary: `${e.role}: ${e.action}` };
    case 'ALERT_ACKNOWLEDGED': return { severity: 'INFO', summary: `Alert ${e.alertId} acknowledged` };
    case 'REFERENCE_COMMAND_SKIPPED': return { severity: 'WARNING', summary: `Reference world skipped ${e.command} ${e.target}: ${e.reason}` };
    case 'TERRAIN_SOURCE_CHANGED': return { severity: ['integrity-failed', 'dataset-unavailable', 'reference-unavailable', 'reference-desync'].includes(e.reason) ? 'WARNING' : 'INFO', summary: e.mode === 'SIMULATED' ? `Terrain → SIMULATED (${e.reason})` : `Terrain ${e.mode}: ${e.datasetId} (${e.dataKind}, ${e.reason})` };
    case 'ENVIRONMENT_UPDATED': return { severity: 'INFO', summary: e.mode === 'SIMULATED' ? `Environment → SIMULATED (${e.reason})` : `Environment ${e.mode}: ${e.datasetId} @ ${e.datasetTime} (${e.reason})` };
    case 'HAZARD_ATMOSPHERE_CHANGED': return { severity: e.level === 'SEVERE' ? 'CRITICAL' : e.level === 'HIGH' ? 'WARNING' : 'INFO', summary: `Atmosphere ${e.prev} → ${e.level} (dust ${fx(e.dustPotential, 2)}, heat ${fx(e.heatStress, 2)}, sensor wind noise ${fx(e.windNoiseRms, 1)}${e.sensorInterference ? ', sensor interference' : ''})` };
    case 'HAZARD_THREAT_LEVEL_CHANGED': return { severity: e.level === 'CRITICAL' ? 'CRITICAL' : e.level === 'HIGH' ? 'WARNING' : 'INFO', summary: `Threat ${e.prev} → ${e.level} (index ${e.index}, ${e.sector})` };
    case 'HAZARD_WORM_APPROACH': return { severity: 'WARNING', summary: `${e.wormId} closing on ${e.zoneName}: ${fx(e.distance)} units${e.etaTicks != null ? `, ETA ${e.etaTicks} ticks` : ''}` };
    case 'HAZARD_ZONE_EXPOSURE_CHANGED': return { severity: e.band === 'CRITICAL' ? 'CRITICAL' : e.band === 'DANGER' ? 'WARNING' : 'INFO', summary: `${e.zoneName} exposure ${e.prev} → ${e.band} (factor ${fx(e.factor, 2)})` };
    case 'HAZARD_LOCK_ENGAGED': return { severity: 'CRITICAL', summary: `HAZARD_LOCK on ${e.zoneName}: ${e.reason}` };
    case 'HAZARD_LOCK_RELEASED': return { severity: 'INFO', summary: `HAZARD_LOCK released on ${e.zoneName}: ${e.reason}` };
    case 'HAZARD_FIELD_UPDATED': return { severity: 'INFO', summary: `Hazard field updated (peak cell risk ${fx(e.peakCellRisk)})` };
    case 'HAZARD_DECOY_CHANGED': return { severity: 'INFO', summary: e.active ? `Thumper active at (${fx(e.x ?? 0)}, ${fx(e.y ?? 0)})` : 'Thumper silenced' };
    case 'WATER_ALLOCATION_CHANGED': return { severity: e.mode === 'EMERGENCY' ? 'CRITICAL' : e.mode === 'CONSERVE' ? 'WARNING' : 'INFO', summary: `Water ${e.prev} → ${e.mode}: cooling ${fx(e.grantedLph, 0)}/${fx(e.demandLph, 0)} L/h (${e.reason})` };
    case 'WATER_SCARCITY_CONSTRAINT': return { severity: e.throttle < 0.6 ? 'WARNING' : 'INFO', summary: `Cooling throttle ${fx(e.prev * 100, 0)}% → ${fx(e.throttle * 100, 0)}% (${e.reason})` };
    case 'WATER_DEMAND_CHANGED': return { severity: 'INFO', summary: `Cooling demand ${fx(e.prev, 0)} → ${fx(e.demandLph, 0)} L/h (${e.reason})` };
    case 'WATER_EMERGENCY': return { severity: 'CRITICAL', summary: `WATER EMERGENCY: reserve ${fx(e.reservePct)}%, ${fx(e.daysRemaining)} days left` };
    case 'WATER_RECOVERED': return { severity: 'INFO', summary: `Water reserve recovered to ${fx(e.reservePct)}%` };
    case 'WATER_CARGO_LOADED': return { severity: 'INFO', summary: `${unitLabel(e.unitId)} loaded ${fx(e.liters, 0)} L` };
    case 'WATER_RESUPPLIED': return { severity: 'INFO', summary: `${unitLabel(e.unitId)} delivered ${fx(e.liters, 0)} L → reserve ${fx(e.reservePct)}%` };
    case 'SPICE_BATCH_READY': return { severity: 'INFO', summary: `${e.zoneName} buffer holds ${fx(e.stockKg, 0)} kg awaiting pickup` };
    case 'SPICE_THROUGHPUT_CHANGED': return { severity: e.efficiency < e.prev - 0.15 ? 'WARNING' : 'INFO', summary: `Production efficiency ${fx(e.prev * 100, 0)}% → ${fx(e.efficiency * 100, 0)}% (${e.limiter}${e.zoneId ? `, ${e.zoneId}` : ''})` };
    case 'SPICE_ZONE_STATUS_CHANGED': return { severity: e.status === 'HAZARD_LOCK' ? 'WARNING' : 'INFO', summary: `${e.zoneName} ${e.prev} → ${e.status} (${e.reason})` };
    case 'SPICE_REBALANCED': return { severity: 'INFO', summary: `Fleet rebalanced (${e.reason}): ${e.harvestersDeployed} crawlers, ${e.yieldGainPct >= 0 ? '+' : ''}${fx(e.yieldGainPct)}% yield, ${fx(e.waterNeedLph, 0)} L/h cooling` };
    case 'SPICE_CARGO_LOADED': return { severity: 'INFO', summary: `${unitLabel(e.unitId)} loaded ${fx(e.kg, 0)} kg at ${e.zoneId}` };
    case 'SPICE_DELIVERY_SETTLED': return { severity: 'INFO', summary: `Settled ${fx(e.kg, 0)} kg from ${e.zoneName} at ${fx(e.priceSolaris, 0)} Sol/kg${e.escrowed ? ' (revenue in ESCROW)' : ''}` };
    case 'FLEET_DISPATCHED': return { severity: 'INFO', summary: `${unitLabel(e.unitId)} → ${e.targetName} (${e.kind}, risk ${fx(e.routeRisk)}, ${fx(e.distanceKm)} km)` };
    case 'FLEET_ROUTE_UPDATED': return { severity: 'INFO', summary: `${e.callsign} rerouted to ${e.targetName}: risk ${fx(e.oldRisk)} → ${fx(e.newRisk)} (${e.reason})` };
    case 'FLEET_UNIT_HELD': return { severity: 'WARNING', summary: `${e.callsign} holding: ${e.reason}` };
    case 'FLEET_UNIT_RESUMED': return { severity: 'INFO', summary: `${e.callsign} resumed` };
    case 'FLEET_MISSION_ABORTED': return { severity: 'WARNING', summary: `${e.callsign} mission aborted: ${e.reason}${e.cargoLost ? ' (cargo lost)' : ''}` };
    case 'FLEET_UNIT_DAMAGED': return { severity: 'WARNING', summary: `${e.callsign} integrity ${fx(e.integrityPct, 0)}% (${e.reason})` };
    case 'FLEET_ARRIVED_AT_ZONE': return { severity: 'INFO', summary: `${unitLabel(e.unitId)} arrived at ${e.zoneId}` };
    case 'FLEET_ARRIVED_AT_SITE': return { severity: 'INFO', summary: `${unitLabel(e.unitId)} arrived at ${e.siteId}` };
    case 'FLEET_DELIVERED': return { severity: 'INFO', summary: `${e.callsign} delivered ${fx(e.amount, 0)} ${e.cargo === 'SPICE' ? 'kg spice' : 'L water'} from ${e.originName}` };
    case 'TERRAIN_MODIFIED': return { severity: 'INFO', summary: `Terrain edited (${e.cells} cells, ${e.by})` };
    case 'SECURITY_RECORDED': return { severity: 'INFO', summary: `Ledger ${e.txId} sealed (${e.category}, ref #${e.refSeq})` };
    case 'SECURITY_ANOMALY_FLAGGED': return { severity: 'WARNING', summary: `${e.txId} flagged, score ${e.score}` };
    case 'SECURITY_TAMPER_DETECTED': return { severity: 'CRITICAL', summary: `LEDGER TAMPER detected${e.brokenAtIndex != null ? ` at block #${e.brokenAtIndex}` : ''}` };
    case 'SECURITY_INTEGRITY_RESTORED': return { severity: 'INFO', summary: `Ledger integrity restored (${e.verifiedBlocks} blocks)` };
    default: return { severity: 'INFO', summary: String(type) };
  }
}

/** Events that are bookkeeping rather than news; the feed can hide them. */
export const QUIET_EVENTS: ReadonlySet<EventType> = new Set(['CLOCK_TICK', 'SECURITY_RECORDED', 'HAZARD_FIELD_UPDATED']);

// ---------------------------------------------------------------------------
// Bus
// ---------------------------------------------------------------------------

export const MAX_EVENT_DEPTH = 8;
export const MAX_EVENTS_PER_DRAIN = 600;
export const EVENT_LOG_LIMIT = 160;

export type Handler<C> = (event: SimEvent, ctx: C) => void;

const ENGINES: EngineId[] = ['spice', 'sandworm', 'water', 'security', 'pathfinding', 'orchestrator'];

export function emptyBusStats(): BusStats {
  return {
    published: 0,
    delivered: 0,
    rejected: 0,
    loopGuardDrops: 0,
    maxDepthSeen: 0,
    perEngine: Object.fromEntries(ENGINES.map((e) => [e, { published: 0, consumed: 0 }])) as BusStats['perEngine'],
  };
}

export class EventBus<C> {
  private handlers = new Map<EventType, Array<{ engine: EngineId; fn: Handler<C> }>>();
  private queue: SimEvent[] = [];
  private seq: number;
  private recordIndex = new Map<number, EventRecord>();
  current: SimEvent | null = null;
  records: EventRecord[] = [];
  stats: BusStats = emptyBusStats();
  tick = 0;
  /** Set to rethrow handler errors (tests); otherwise they are counted and reported via onError. */
  strict = false;
  onError: (err: unknown, event: SimEvent, engine: EngineId) => void = () => undefined;
  /** Observer called for every accepted event at publish time (used by the hazard mirror on the reference world only). */
  onPublish?: (event: SimEvent) => void;

  constructor(startSeq = 0) {
    this.seq = startSeq;
  }

  get lastSeq(): number {
    return this.seq;
  }

  restore(records: EventRecord[], stats: BusStats, lastSeq: number) {
    this.records = records.slice(-EVENT_LOG_LIMIT);
    this.recordIndex = new Map(this.records.map((r) => [r.seq, r]));
    this.stats = stats;
    this.seq = Math.max(this.seq, lastSeq);
  }

  subscribe<T extends EventType>(
    type: T,
    engine: EngineId,
    fn: (event: SimEvent<T>, ctx: C) => void,
  ): void {
    const list = this.handlers.get(type) ?? [];
    list.push({ engine, fn: fn as unknown as Handler<C> });
    this.handlers.set(type, list);
  }

  /** Engines that subscribe to a type, in delivery order (for introspection and tests). */
  subscribersOf(type: EventType): EngineId[] {
    return (this.handlers.get(type) ?? []).map((h) => h.engine);
  }

  /**
   * `relay` is used only by the hazard mirror: it supplies the causal parent of an event that was produced in the reference
   * world and is being published once in this one. Normal publishes never pass it, so their behaviour is unchanged.
   */
  publish<T extends EventType>(
    type: T,
    source: EngineId,
    payload: EventPayloads[T],
    relay?: { parent: SimEvent | null },
  ): SimEvent<T> | null {
    const parent = relay ? relay.parent : this.current;
    const invalid = validatePayload(type, payload);
    if (invalid) {
      this.stats.rejected++;
      if (this.strict) throw new Error(`Invalid ${type} event from ${source}: ${invalid}`);
      return null;
    }
    const depth = parent ? parent.depth + 1 : 0;
    // Loop guard: an event may not be re-emitted by its own causal descendants.
    if (parent && (parent.lineage.includes(type) || parent.type === type)) {
      this.stats.loopGuardDrops++;
      if (this.strict) throw new Error(`Event loop blocked: ${type} re-emitted inside its own causal chain`);
      return null;
    }
    if (depth > MAX_EVENT_DEPTH) {
      this.stats.loopGuardDrops++;
      if (this.strict) throw new Error(`Event depth limit exceeded by ${type}`);
      return null;
    }
    if (this.queue.length >= MAX_EVENTS_PER_DRAIN) {
      this.stats.loopGuardDrops++;
      return null;
    }

    const ev: SimEvent<T> = {
      seq: ++this.seq,
      tick: this.tick,
      type,
      source,
      payload,
      causedBy: parent ? parent.seq : null,
      depth,
      lineage: parent ? [...parent.lineage, parent.type] : [],
    };
    this.queue.push(ev as unknown as SimEvent);
    this.onPublish?.(ev as unknown as SimEvent);
    this.stats.published++;
    this.stats.perEngine[source].published++;
    if (depth > this.stats.maxDepthSeen) this.stats.maxDepthSeen = depth;

    const meta = describeEvent(type, payload);
    const rec: EventRecord = {
      seq: ev.seq,
      tick: ev.tick,
      type,
      source,
      consumedBy: [],
      causedBy: ev.causedBy,
      depth,
      severity: meta.severity,
      summary: meta.summary,
    };
    this.records.push(rec);
    this.recordIndex.set(rec.seq, rec);
    if (this.records.length > EVENT_LOG_LIMIT) {
      const dropped = this.records.shift()!;
      this.recordIndex.delete(dropped.seq);
    }
    return ev;
  }

  /** Delivers queued events in FIFO order until the queue is empty. Handlers may publish more events. */
  drain(ctx: C): number {
    let delivered = 0;
    while (this.queue.length > 0) {
      const ev = this.queue.shift()!;
      const subs = this.handlers.get(ev.type) ?? [];
      for (const sub of subs) {
        this.current = ev;
        try {
          sub.fn(ev, ctx);
          delivered++;
          this.stats.delivered++;
          this.stats.perEngine[sub.engine].consumed++;
          const rec = this.recordIndex.get(ev.seq);
          if (rec && !rec.consumedBy.includes(sub.engine)) rec.consumedBy.push(sub.engine);
        } catch (err) {
          this.stats.rejected++;
          this.onError(err, ev, sub.engine);
          if (this.strict) {
            this.current = null;
            this.queue = [];
            throw err;
          }
        } finally {
          this.current = null;
        }
      }
    }
    return delivered;
  }
}
