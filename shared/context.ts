import type { Signer } from './crypto';
import type { EventBus, EventPayloads, EventType, SimEvent } from './events';
import { GRID_COLS, GRID_ROWS } from './pathfinder';
import type { EngineId, GridPoint, SimulationState, SpiceZone } from './types';

export const SCHEMA_VERSION = 3;
export const TICK_MINUTES = 15;
const BASE_EPOCH_MS = Date.UTC(2026, 11, 11, 6, 0, 0);
const BASE_CYCLE = 108;

/** Deterministic simulated wall-clock: no Date.now() inside the engines. */
export function simTimestamp(cycle: number): string {
  return new Date(BASE_EPOCH_MS + (cycle - BASE_CYCLE) * TICK_MINUTES * 60_000).toISOString();
}

/**
 * Which slice of SimulationState each engine may write. Engines read everything but mutate only
 * what they own; any cross-engine change must travel as an event. `commit` enforces this.
 */
export const OWNERSHIP: Record<EngineId, ReadonlyArray<keyof SimulationState>> = {
  spice: [
    'zones',
    'harvesters',
    'optimizationConfig',
    'optimizationEffective',
    'optimization',
    'economy',
    'yieldForecast',
    'spiceReserveKg',
    'spiceYieldKgHr',
    'autopilot',
    'lastRebalanceTick',
  ],
  sandworm: ['sandworm', 'hazard'],
  water: ['water'],
  security: ['transactions', 'ledgerTotal', 'audit', 'ledgerAnchor'],
  pathfinding: ['terrain', 'cellRisk', 'stormCells', 'fleet'],
  orchestrator: [
    'schemaVersion',
    'cycle',
    'sol',
    'timestamp',
    'clock',
    'scenario',
    'scenarioConfig',
    'running',
    'speedMultiplier',
    'alerts',
    'events',
    'bus',
    'metrics',
    'telemetryHistory',
    'environment',
    'geo',
  ],
};

export interface SimContext {
  state: SimulationState;
  signer: Signer;
  bus: EventBus<SimContext>;
  emit<T extends EventType>(type: T, source: EngineId, payload: EventPayloads[T]): SimEvent<T> | null;
  commit<K extends keyof SimulationState>(engine: EngineId, key: K, value: SimulationState[K]): void;
  timestamp(): string;
  /** Sequence number of the event currently being handled (0 outside event handling). */
  currentSeq(): number;
  /**
   * True only while real-terrain relief is active: the Hazard engine is then dormant in this world and its outputs are
   * mirrored from the relief-blind reference world (see shared/engine/hazardMirror.ts). Undefined otherwise.
   */
  hazardMirror?: boolean;
}

export function makeContext(
  state: SimulationState,
  signer: Signer,
  bus: EventBus<SimContext>,
): SimContext {
  const ctx: SimContext = {
    state,
    signer,
    bus,
    emit: (type, source, payload) => bus.publish(type, source, payload),
    commit(engine, key, value) {
      if (!OWNERSHIP[engine].includes(key)) {
        throw new Error(`Ownership violation: engine "${engine}" may not write state.${String(key)}`);
      }
      (ctx.state as unknown as Record<string, unknown>)[key as string] = value;
    },
    timestamp: () => simTimestamp(ctx.state.cycle),
    currentSeq: () => bus.current?.seq ?? 0,
  };
  return ctx;
}

// ---------------------------------------------------------------------------
// Small helpers shared by engines
// ---------------------------------------------------------------------------

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const round1 = (v: number) => Math.round(v * 10) / 10;
export const round2 = (v: number) => Math.round(v * 100) / 100;

export function zoneById(state: SimulationState, id: string): SpiceZone | undefined {
  return state.zones.find((z) => z.id === id);
}

export function samePoint(a: GridPoint, b: GridPoint): boolean {
  return a.x === b.x && a.y === b.y;
}

export const GRID_CELLS = GRID_COLS * GRID_ROWS;

/** Effective storm drag on spice yield, derived from the scenario and its operator-set intensity. */
export function effectiveStormDrag(state: SimulationState): number {
  return state.scenario === 'coriolis_storm' ? state.scenarioConfig.stormIntensity : 0.04;
}
