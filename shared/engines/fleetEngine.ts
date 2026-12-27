/**
 * ENGINE 5: Intelligent pathfinding & fleet optimisation.
 *
 * Owns: terrain, cellRisk, stormCells, fleet.
 * Publishes: FLEET_DISPATCHED, FLEET_ROUTE_UPDATED, FLEET_UNIT_HELD / RESUMED,
 *            FLEET_MISSION_ABORTED, FLEET_UNIT_DAMAGED, FLEET_ARRIVED_AT_ZONE / SITE,
 *            FLEET_DELIVERED, TERRAIN_MODIFIED.
 * Consumes:  TERRAIN_SOURCE_CHANGED (hybrid terrain: routes are re-evaluated; relief only scales movement cost),
 *            HAZARD_FIELD_UPDATED / HAZARD_LOCK_ENGAGED (worm positions become per-cell route risk),
 *            SPICE_BATCH_READY / SPICE_ZONE_STATUS_CHANGED / WATER_EMERGENCY / WATER_ALLOCATION_CHANGED
 *            (dispatch priorities),
 *            SPICE_CARGO_LOADED / WATER_CARGO_LOADED (start the inbound leg),
 *            SCENARIO_CHANGED (storm cells), TERRAIN_MODIFIED, SECURITY_TAMPER_DETECTED /
 *            SECURITY_INTEGRITY_RESTORED (spice-hauling freeze while the books cannot be trusted;
 *            the water tanker is exempt).
 *
 * Routes come from the risk-weighted A* in pathfinder.ts, evaluated against the *live* terrain
 * (storm cells) and a per-cell worm-risk layer derived from current sandworm positions.
 */
import type { EventBus } from '../events';
import type { SimContext } from '../context';
import { clamp, round1 } from '../context';
import {
  findDesertPath,
  GRID_COLS,
  GRID_ROWS,
  keyOf,
  mapToGrid,
  summarizePath,
  TERRAIN_META,
  WORM_SIGN_RISK,
  createInitialDesertGrid,
} from '../pathfinder';
import type {
  FleetMission,
  FleetState,
  FleetUnit,
  GridPoint,
  PathAlgorithm,
  PathfindingResult,
  SimulationState,
  TerrainType,
} from '../types';
import { BATCH_READY_KG } from './spiceEngine';
import { reliefFieldOf } from '../terrainRelief';

export const CELLS_PER_TICK = 4;
/** A route whose worst cell is at or above this risk is not driven; the unit holds instead. */
export const HOLD_RISK = 15;
export const MAX_HOLD_TICKS = 10;
const REPAIR_TICKS = 8;

// ---------------------------------------------------------------------------
// Live risk field
// ---------------------------------------------------------------------------

export function stormBlob(tick: number): GridPoint[] {
  const cx = 6 + ((tick * 0.7) % 16);
  const cy = 9 + Math.sin(tick * 0.15) * 4;
  const out: GridPoint[] = [];
  for (let y = 0; y < GRID_ROWS; y++)
    for (let x = 0; x < GRID_COLS; x++) if (Math.hypot(x - cx, y - cy) <= 2.6) out.push({ x, y });
  return out;
}

export function computeCellRisk(s: SimulationState): number[] {
  const risk = new Array<number>(GRID_COLS * GRID_ROWS).fill(0);
  for (const w of s.sandworm.worms) {
    const gx = (w.x / 100) * GRID_COLS - 0.5;
    const gy = (w.y / 100) * GRID_ROWS - 0.5;
    const peak = 0.32 * w.agitation;
    for (let y = Math.max(0, Math.floor(gy - 5)); y <= Math.min(GRID_ROWS - 1, Math.ceil(gy + 5)); y++) {
      for (let x = Math.max(0, Math.floor(gx - 5)); x <= Math.min(GRID_COLS - 1, Math.ceil(gx + 5)); x++) {
        const d2 = (x - gx) ** 2 + (y - gy) ** 2;
        const v = peak * Math.exp(-d2 / (2 * 1.7 * 1.7));
        if (v > 0.5) risk[keyOf(x, y)] += v;
      }
    }
  }
  return risk.map((v) => Math.round(v * 10) / 10);
}

/** Sensed worm risk at a cell plus the confirmed-hazard weight of any worm sign painted on it. */
export function cellHazard(s: SimulationState, grid: TerrainType[][], p: GridPoint): number {
  return (s.cellRisk[keyOf(p.x, p.y)] ?? 0) + (grid[p.y][p.x] === 'worm_zone' ? WORM_SIGN_RISK : 0);
}

export function effectiveGrid(s: SimulationState): TerrainType[][] {
  if (s.stormCells.length === 0) return s.terrain;
  const grid = s.terrain.map((row) => row.slice());
  for (const c of s.stormCells) grid[c.y][c.x] = 'coriolis_storm';
  return grid;
}

function refreshField(ctx: SimContext) {
  const s = ctx.state;
  ctx.commit('pathfinding', 'stormCells', s.scenario === 'coriolis_storm' ? stormBlob(s.clock.tick) : []);
  ctx.commit('pathfinding', 'cellRisk', computeCellRisk(ctx.state));
}

/** Real relief for route costs, or undefined in SIMULATED mode (then every cost is exactly the baseline's). */
const reliefOf = (s: SimulationState) => reliefFieldOf(s.geo);

function routeOptions(f: FleetState) {
  return { algorithm: f.routeAlgorithm, wormRiskWeight: f.wormRiskWeight, waterWeight: f.waterWeight };
}

export function planRoute(
  s: SimulationState,
  from: GridPoint,
  to: GridPoint,
  opts?: Partial<{ algorithm: PathAlgorithm; wormRiskWeight: number; waterWeight: number }>,
): PathfindingResult {
  return findDesertPath(effectiveGrid(s), from, to, { ...routeOptions(s.fleet), ...opts }, s.cellRisk, reliefOf(s));
}

// ---------------------------------------------------------------------------
// Unit helpers
// ---------------------------------------------------------------------------

type Patch = Partial<FleetUnit>;

function withRoute(u: FleetUnit, res: PathfindingResult, s: SimulationState): Patch {
  const sum = summarizePath(effectiveGrid(s), res.path, s.cellRisk, reliefOf(s));
  return {
    path: res.path.slice(1),
    routeRisk: sum.cumulativeWormRisk,
    routeDistanceKm: sum.distanceKm,
    routeWaterL: sum.estimatedWaterL,
    routeMaxCellRisk: sum.maxCellRisk,
    replans: u.replans,
    // Present only while real relief is active, so SIMULATED unit records are identical to the baseline's.
    ...(sum.ascentM !== undefined ? { routeAscentM: sum.ascentM } : {}),
  };
}

/**
 * The terrain source changed: bring each in-flight unit's relief-dependent numbers in line with it, without
 * touching its path, risk or distance (relief never enters those). With relief on, ascent and the water estimate
 * describe the remaining route under the new source; with relief off, the ascent field is removed so a
 * SIMULATED run never carries a relief-derived value. Both numbers are display-only (nothing consumes them).
 */
function refreshReliefMetrics(ctx: SimContext) {
  const s = ctx.state;
  const relief = reliefOf(s);
  const grid = effectiveGrid(s);
  let changed = false;
  const units = s.fleet.units.map((u) => {
    const { routeAscentM, ...rest } = u;
    if (u.path.length === 0) {
      if (relief || routeAscentM === undefined) return u;
      changed = true;
      return rest as FleetUnit;
    }
    const sum = summarizePath(grid, [u.pos, ...u.path], s.cellRisk, relief);
    changed = true;
    return { ...rest, routeWaterL: sum.estimatedWaterL, ...(sum.ascentM !== undefined ? { routeAscentM: sum.ascentM } : {}) } as FleetUnit;
  });
  if (changed) commitUnits(ctx, units);
}

function destinationOf(s: SimulationState, u: FleetUnit): GridPoint | null {
  if (u.state === 'ENROUTE' && u.mission) return u.mission.target;
  if (u.state === 'RETURNING' || u.state === 'HELD') {
    if (u.mission && u.mission.phase === 'OUTBOUND') return u.mission.target;
    return s.fleet.depot.cell;
  }
  return null;
}

function commitUnits(ctx: SimContext, units: FleetUnit[], extra: Partial<FleetState> = {}) {
  ctx.commit('pathfinding', 'fleet', { ...ctx.state.fleet, ...extra, units });
}

function abortMission(
  ctx: SimContext,
  u: FleetUnit,
  reason: string,
  cargoLost = false,
): FleetUnit {
  const s = ctx.state;
  if (!u.mission) return u;
  ctx.emit('FLEET_MISSION_ABORTED', 'pathfinding', {
    unitId: u.id,
    callsign: u.callsign,
    missionId: u.mission.id,
    reason,
    cargoLost,
  });
  const res = planRoute(s, u.pos, s.fleet.depot.cell);
  const base: FleetUnit = {
    ...u,
    mission: { ...u.mission, phase: 'ABORTED' },
    state: 'RETURNING',
    holdReason: null,
    holdTicks: 0,
    cargoKg: cargoLost ? 0 : u.cargoKg,
    cargoL: cargoLost ? 0 : u.cargoL,
  };
  return { ...base, ...withRoute(base, res, s) };
}

/** Re-evaluate every moving unit's route against the current risk field. */
export function reviewRoutes(ctx: SimContext, reason: string, force = false) {
  const s = ctx.state;
  const grid = effectiveGrid(s);
  let totalReplans = s.fleet.totalReplans;
  const units = s.fleet.units.map((u) => {
    if (!(u.state === 'ENROUTE' || u.state === 'RETURNING' || u.state === 'HELD')) return u;
    const dest = destinationOf(s, u);
    if (!dest) return u;
    if (u.pos.x === dest.x && u.pos.y === dest.y) return u;

    const oldPath = [u.pos, ...u.path];
    const old = summarizePath(grid, oldPath, s.cellRisk, reliefOf(s));
    const res = findDesertPath(grid, u.pos, dest, routeOptions(s.fleet), s.cellRisk, reliefOf(s));
    if (!res.found) return u;
    const nextSum = summarizePath(grid, res.path, s.cellRisk, reliefOf(s));
    const samePath = res.path.length === oldPath.length && res.path.every((p, i) => p.x === oldPath[i].x && p.y === oldPath[i].y);
    // A policy replans by its own objective: risk-aware algorithms by risk, the risk-blind "shortest" policy by distance.
    const riskBlind = s.fleet.routeAlgorithm === 'shortest';
    const gain = riskBlind ? old.distanceKm - nextSum.distanceKm : old.cumulativeWormRisk - nextSum.cumulativeWormRisk;
    const threshold = riskBlind ? 0.5 : Math.max(4, old.cumulativeWormRisk * 0.08);
    const adopt = !samePath && (force ? gain > 0.01 || u.path.length === 0 : gain >= threshold);

    let unit = u;
    if (adopt) {
      unit = { ...u, ...withRoute(u, res, s), replans: u.replans + 1 };
      totalReplans++;
      ctx.emit('FLEET_ROUTE_UPDATED', 'pathfinding', {
        unitId: u.id,
        callsign: u.callsign,
        reason,
        targetName: u.mission?.targetName ?? s.fleet.depot.name,
        oldRisk: old.cumulativeWormRisk,
        newRisk: nextSum.cumulativeWormRisk,
        oldKm: old.distanceKm,
        newKm: nextSum.distanceKm,
      });
    } else {
      // Keep the plan but refresh its exposure numbers against the new field.
      unit = { ...u, routeRisk: old.cumulativeWormRisk, routeMaxCellRisk: old.maxCellRisk };
    }

    // Hold / resume decision on the route we are actually going to drive.
    const here = cellHazard(s, grid, unit.pos);
    const blocked = unit.routeMaxCellRisk >= HOLD_RISK && here < HOLD_RISK;
    if (blocked && unit.state !== 'HELD') {
      const holdReason = `Route crosses cell risk ${unit.routeMaxCellRisk} (limit ${HOLD_RISK})`;
      unit = { ...unit, state: 'HELD', holdReason, holdTicks: 0 };
      ctx.emit('FLEET_UNIT_HELD', 'pathfinding', { unitId: u.id, callsign: u.callsign, reason: holdReason });
    } else if (!blocked && unit.state === 'HELD') {
      unit = {
        ...unit,
        state: unit.mission?.phase === 'OUTBOUND' ? 'ENROUTE' : 'RETURNING',
        holdReason: null,
        holdTicks: 0,
      };
      ctx.emit('FLEET_UNIT_RESUMED', 'pathfinding', { unitId: u.id, callsign: u.callsign });
    }
    return unit;
  });
  commitUnits(ctx, units, { totalReplans });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

interface Candidate {
  kind: 'SPICE_HAUL' | 'WATER_RESUPPLY';
  targetId: string;
  targetName: string;
  target: GridPoint;
  load: number;
  score: number;
  res: PathfindingResult;
}

export function waterUrgency(s: SimulationState): number {
  const a = s.water.allocation;
  const base = clamp((60 - s.water.reservePct) / 10, 0, 6);
  return base + (a.mode === 'EMERGENCY' ? 4 : a.mode === 'CONSERVE' ? 1.5 : 0);
}

function candidatesFor(s: SimulationState, u: FleetUnit, units: FleetUnit[]): Candidate[] {
  const out: Candidate[] = [];
  const grid = effectiveGrid(s);
  const opts = routeOptions(s.fleet);
  if (u.kind === 'HAULER') {
    for (const z of s.zones) {
      if (z.status === 'HAZARD_LOCK') continue;
      const exposure = s.hazard.zoneExposure.find((e) => e.zoneId === z.id);
      if (exposure && exposure.band === 'CRITICAL') continue;
      const reserved = units.reduce((n, o) => (o.mission?.kind === 'SPICE_HAUL' && o.mission.targetId === z.id && o.mission.phase === 'OUTBOUND' ? n + o.mission.expectedLoad : n), 0);
      const available = z.stockKg - reserved;
      if (available < BATCH_READY_KG) continue;
      const target = mapToGrid(z.x, z.y);
      const res = findDesertPath(grid, s.fleet.depot.cell, target, opts, s.cellRisk, reliefOf(s));
      if (!res.found) continue;
      const sum = summarizePath(grid, res.path, s.cellRisk, reliefOf(s));
      if (sum.maxCellRisk >= HOLD_RISK) continue;
      const load = Math.min(u.capacityKg, available);
      const value = (load * s.economy.priceSolaris) / 600;
      out.push({
        kind: 'SPICE_HAUL',
        targetId: z.id,
        targetName: z.name,
        target,
        load,
        score: Math.round(((value * (0.5 + z.richness)) / (1 + sum.cumulativeWormRisk / 60)) * 10) / 10,
        res,
      });
    }
  } else {
    const urgency = waterUrgency(s);
    if (urgency <= 0) return out;
    for (const site of s.water.sites) {
      const reserved = units.reduce((n, o) => (o.mission?.kind === 'WATER_RESUPPLY' && o.mission.targetId === site.id && o.mission.phase === 'OUTBOUND' ? n + o.mission.expectedLoad : n), 0);
      const available = site.cacheL - reserved;
      if (available < 1200) continue;
      const target = mapToGrid(site.x, site.y);
      const res = findDesertPath(grid, s.fleet.depot.cell, target, opts, s.cellRisk, reliefOf(s));
      if (!res.found) continue;
      const sum = summarizePath(grid, res.path, s.cellRisk, reliefOf(s));
      if (sum.maxCellRisk >= HOLD_RISK) continue;
      const load = Math.min(u.capacityL, available);
      out.push({
        kind: 'WATER_RESUPPLY',
        targetId: site.id,
        targetName: site.name,
        target,
        load,
        score: Math.round(((urgency * load) / 1000 / (1 + sum.cumulativeWormRisk / 60)) * 10) / 10,
        res,
      });
    }
  }
  return out.sort((a, b) => b.score - a.score);
}

function startMission(ctx: SimContext, u: FleetUnit, c: Candidate): FleetUnit {
  const s = ctx.state;
  const mission: FleetMission = {
    id: `M-${s.clock.tick}-${u.id}`,
    kind: c.kind,
    targetId: c.targetId,
    targetName: c.targetName,
    target: c.target,
    phase: 'OUTBOUND',
    priority: c.score,
    expectedLoad: c.load,
    startedTick: s.clock.tick,
  };
  const unit: FleetUnit = { ...u, mission, state: 'ENROUTE', holdReason: null, holdTicks: 0 };
  const withR = { ...unit, ...withRoute(unit, c.res, s) };
  ctx.emit('FLEET_DISPATCHED', 'pathfinding', {
    unitId: u.id,
    missionId: mission.id,
    kind: c.kind,
    targetId: c.targetId,
    targetName: c.targetName,
    priority: c.score,
    routeRisk: withR.routeRisk,
    distanceKm: withR.routeDistanceKm,
  });
  return withR;
}

export function dispatchIdle(ctx: SimContext) {
  const s = ctx.state;
  if (!s.fleet.autoDispatch) return;
  let units = s.fleet.units;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (u.state !== 'IDLE' || u.operatorHold || u.mission) continue;
    // A ledger fault freezes *spice* hauling. The water tanker is life-critical and is never frozen.
    if (s.fleet.suspendedBySecurity && u.kind === 'HAULER') continue;
    const best = candidatesFor(s, u, units)[0];
    if (!best) continue;
    units = units.map((x, j) => (j === i ? startMission(ctx, u, best) : x));
  }
  if (units !== s.fleet.units) commitUnits(ctx, units);
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

export function fleetTick(ctx: SimContext) {
  refreshField(ctx);
  reviewRoutes(ctx, 'Risk field drift');

  const s = ctx.state;
  const grid = effectiveGrid(s);
  let completed = s.fleet.completedMissions;
  let aborted = s.fleet.abortedMissions;
  const arrivals: Array<() => void> = [];
  const units = s.fleet.units.map((u0): FleetUnit => {
    let u = u0;

    if (u.state === 'REPAIR') {
      const left = u.repairTicks - 1;
      return left <= 0 ? { ...u, state: 'IDLE', repairTicks: 0, integrityPct: 100 } : { ...u, repairTicks: left };
    }

    if (u.state === 'HELD') {
      const holdTicks = u.holdTicks + 1;
      if (holdTicks >= MAX_HOLD_TICKS && u.mission) {
        aborted++;
        return abortMission(ctx, { ...u, holdTicks }, `No safe route for ${holdTicks} ticks`);
      }
      return { ...u, holdTicks };
    }

    if ((u.state === 'ENROUTE' || u.state === 'RETURNING') && !u.operatorHold) {
      let steps = CELLS_PER_TICK;
      let pos = u.pos;
      let path = u.path;
      while (steps-- > 0 && path.length > 0) {
        pos = path[0];
        path = path.slice(1);
      }
      u = { ...u, pos, path };

      // Environmental damage when caught inside a worm's hot zone.
      const here = cellHazard(ctx.state, grid, pos);
      if (here >= HOLD_RISK) {
        const before = u.integrityPct;
        const integrity = Math.max(0, round1(before - (here - 14) * 1.5));
        u = { ...u, integrityPct: integrity };
        const crossed = [75, 50, 25].find((th) => before > th && integrity <= th);
        if (crossed) {
          ctx.emit('FLEET_UNIT_DAMAGED', 'pathfinding', { unitId: u.id, callsign: u.callsign, integrityPct: integrity, reason: `Caught in worm field or on worm sign (cell risk ${here})` });
        }
        if (integrity <= 0) {
          aborted++;
          ctx.emit('FLEET_MISSION_ABORTED', 'pathfinding', { unitId: u.id, callsign: u.callsign, missionId: u.mission?.id ?? 'n/a', reason: 'Unit destroyed by worm', cargoLost: u.cargoKg + u.cargoL > 0 });
          return { ...u, state: 'REPAIR', repairTicks: REPAIR_TICKS, mission: null, path: [], pos: { ...u.home }, cargoKg: 0, cargoL: 0, routeRisk: 0, routeDistanceKm: 0, routeMaxCellRisk: 0 };
        }
      }

      if (path.length === 0) {
        const unit = u;
        if (unit.state === 'ENROUTE' && unit.mission) {
          const m = unit.mission;
          u = { ...unit, state: 'LOADING' };
          arrivals.push(() => {
            if (m.kind === 'SPICE_HAUL') ctx.emit('FLEET_ARRIVED_AT_ZONE', 'pathfinding', { unitId: unit.id, zoneId: m.targetId, requestKg: unit.capacityKg });
            else ctx.emit('FLEET_ARRIVED_AT_SITE', 'pathfinding', { unitId: unit.id, siteId: m.targetId, requestL: unit.capacityL });
          });
        } else if (unit.state === 'RETURNING') {
          const m = unit.mission;
          const cargo = unit.cargoKg > 0 ? 'SPICE' : unit.cargoL > 0 ? 'WATER' : null;
          if (cargo && m) {
            completed++;
            const amount = cargo === 'SPICE' ? unit.cargoKg : unit.cargoL;
            arrivals.push(() =>
              ctx.emit('FLEET_DELIVERED', 'pathfinding', { unitId: unit.id, callsign: unit.callsign, cargo, amount, originId: m.targetId, originName: m.targetName }),
            );
          }
          u = { ...unit, state: 'IDLE', mission: null, cargoKg: 0, cargoL: 0, routeRisk: 0, routeDistanceKm: 0, routeWaterL: 0, routeMaxCellRisk: 0 };
        }
      }
    }
    return u;
  });
  commitUnits(ctx, units, { completedMissions: completed, abortedMissions: aborted });
  for (const fire of arrivals) fire();
  dispatchIdle(ctx);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export function recalculateAll(ctx: SimContext, reason: string) {
  reviewRoutes(ctx, reason, true);
}

export function editTerrain(ctx: SimContext, cells: Array<{ x: number; y: number; terrain: TerrainType }>, by: string) {
  const grid = ctx.state.terrain.map((r) => r.slice());
  let n = 0;
  for (const c of cells) {
    if (c.x < 0 || c.y < 0 || c.x >= GRID_COLS || c.y >= GRID_ROWS || !(c.terrain in TERRAIN_META)) continue;
    if (grid[c.y][c.x] !== c.terrain) {
      grid[c.y][c.x] = c.terrain;
      n++;
    }
  }
  if (n === 0) return 0;
  ctx.commit('pathfinding', 'terrain', grid);
  ctx.emit('TERRAIN_MODIFIED', 'pathfinding', { cells: n, by });
  return n;
}

export function resetTerrain(ctx: SimContext, by: string) {
  ctx.commit('pathfinding', 'terrain', createInitialDesertGrid());
  ctx.emit('TERRAIN_MODIFIED', 'pathfinding', { cells: -1, by });
}

export function setFleetPrefs(
  ctx: SimContext,
  prefs: Partial<{ autoDispatch: boolean; routeAlgorithm: PathAlgorithm; wormRiskWeight: number; waterWeight: number }>,
) {
  const f = ctx.state.fleet;
  ctx.commit('pathfinding', 'fleet', {
    ...f,
    autoDispatch: prefs.autoDispatch ?? f.autoDispatch,
    routeAlgorithm: prefs.routeAlgorithm ?? f.routeAlgorithm,
    wormRiskWeight: clamp(prefs.wormRiskWeight ?? f.wormRiskWeight, 0, 5),
    waterWeight: clamp(prefs.waterWeight ?? f.waterWeight, 0, 3),
  });
  if (prefs.routeAlgorithm || prefs.wormRiskWeight !== undefined || prefs.waterWeight !== undefined) {
    reviewRoutes(ctx, 'Routing preferences changed', true);
  }
}

export function unitCommand(ctx: SimContext, unitId: string, cmd: 'RECALL' | 'HOLD' | 'RELEASE'): boolean {
  const s = ctx.state;
  const idx = s.fleet.units.findIndex((u) => u.id === unitId);
  if (idx < 0) return false;
  let u = s.fleet.units[idx];
  let aborted = s.fleet.abortedMissions;
  if (cmd === 'HOLD') u = { ...u, operatorHold: true };
  else if (cmd === 'RELEASE') u = { ...u, operatorHold: false };
  else if (cmd === 'RECALL' && u.mission && u.mission.phase !== 'ABORTED') {
    aborted++;
    u = abortMission(ctx, u, 'Operator recall');
  } else if (cmd === 'RECALL') return false;
  commitUnits(ctx, s.fleet.units.map((x, i) => (i === idx ? u : x)), { abortedMissions: aborted });
  return true;
}

export function dispatchManual(ctx: SimContext, unitId: string, targetId: string): string | null {
  const s = ctx.state;
  const u = s.fleet.units.find((x) => x.id === unitId);
  if (!u) return 'Unknown unit';
  if (u.kind === 'HAULER' && s.fleet.suspendedBySecurity) return 'Spice hauling is frozen: the ledger failed verification';
  if (u.state !== 'IDLE') return 'Unit is not idle';
  const c = candidatesFor(s, u, s.fleet.units).find((x) => x.targetId === targetId);
  if (!c) return 'Target has no pickup available, is locked, or has no safe route';
  commitUnits(ctx, s.fleet.units.map((x) => (x.id === unitId ? startMission(ctx, u, c) : x)));
  return null;
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

export function registerFleetEngine(bus: EventBus<SimContext>) {
  bus.subscribe('HAZARD_FIELD_UPDATED', 'pathfinding', (_ev, ctx) => {
    refreshField(ctx);
    reviewRoutes(ctx, 'Sandworm movement');
  });

  bus.subscribe('HAZARD_LOCK_ENGAGED', 'pathfinding', (ev, ctx) => {
    const s = ctx.state;
    let aborted = s.fleet.abortedMissions;
    const units = s.fleet.units.map((u) => {
      if (u.mission && u.mission.targetId === ev.payload.zoneId && u.mission.phase === 'OUTBOUND') {
        aborted++;
        return abortMission(ctx, u, `Destination ${ev.payload.zoneName} hazard-locked`);
      }
      return u;
    });
    commitUnits(ctx, units, { abortedMissions: aborted });
    refreshField(ctx);
    reviewRoutes(ctx, `Hazard lock on ${ev.payload.zoneName}`);
  });

  bus.subscribe('SCENARIO_CHANGED', 'pathfinding', (ev, ctx) => {
    refreshField(ctx);
    reviewRoutes(ctx, `Scenario ${ev.payload.scenario}`);
  });

  bus.subscribe('TERRAIN_MODIFIED', 'pathfinding', (_ev, ctx) => reviewRoutes(ctx, 'Terrain modified', true));

  // Real relief switched on or off: re-evaluate in-flight routes. Units adopt a new route only when it lowers
  // worm risk (the existing rule), so relief changes new dispatches and risk-driven replans, not the hold logic.
  bus.subscribe('TERRAIN_SOURCE_CHANGED', 'pathfinding', (_ev, ctx) => {
    refreshReliefMetrics(ctx);
    reviewRoutes(ctx, 'Terrain source changed', true);
  });

  bus.subscribe('SPICE_CARGO_LOADED', 'pathfinding', (ev, ctx) => {
    const s = ctx.state;
    const u = s.fleet.units.find((x) => x.id === ev.payload.unitId);
    if (!u || !u.mission) return;
    startInbound(ctx, u, { cargoKg: ev.payload.kg }, ev.payload.kg <= 0, 'Pickup found empty buffer');
  });

  bus.subscribe('WATER_CARGO_LOADED', 'pathfinding', (ev, ctx) => {
    const u = ctx.state.fleet.units.find((x) => x.id === ev.payload.unitId);
    if (!u || !u.mission) return;
    startInbound(ctx, u, { cargoL: ev.payload.liters }, ev.payload.liters <= 0, 'Site cache was empty');
  });

  bus.subscribe('SPICE_BATCH_READY', 'pathfinding', (_ev, ctx) => dispatchIdle(ctx));
  // A reopened zone is available for pickup immediately rather than on the next tick.
  bus.subscribe('SPICE_ZONE_STATUS_CHANGED', 'pathfinding', (_ev, ctx) => dispatchIdle(ctx));
  bus.subscribe('WATER_EMERGENCY', 'pathfinding', (_ev, ctx) => dispatchIdle(ctx));
  bus.subscribe('WATER_ALLOCATION_CHANGED', 'pathfinding', (_ev, ctx) => dispatchIdle(ctx));

  bus.subscribe('SECURITY_TAMPER_DETECTED', 'pathfinding', (_ev, ctx) => {
    if (ctx.state.fleet.autoDispatch && !ctx.state.fleet.suspendedBySecurity) {
      ctx.commit('pathfinding', 'fleet', { ...ctx.state.fleet, suspendedBySecurity: true });
    }
  });
  bus.subscribe('SECURITY_INTEGRITY_RESTORED', 'pathfinding', (_ev, ctx) => {
    if (ctx.state.fleet.suspendedBySecurity) {
      ctx.commit('pathfinding', 'fleet', { ...ctx.state.fleet, suspendedBySecurity: false });
      dispatchIdle(ctx);
    }
  });
}

function startInbound(ctx: SimContext, u: FleetUnit, cargo: { cargoKg?: number; cargoL?: number }, empty: boolean, emptyReason: string) {
  const s = ctx.state;
  const res = planRoute(s, u.pos, s.fleet.depot.cell);
  let unit: FleetUnit = { ...u, ...cargo, state: 'RETURNING', mission: u.mission ? { ...u.mission, phase: empty ? 'ABORTED' : 'INBOUND' } : null };
  unit = { ...unit, ...withRoute(unit, res, s) };
  let aborted = s.fleet.abortedMissions;
  if (empty && u.mission) {
    aborted++;
    ctx.emit('FLEET_MISSION_ABORTED', 'pathfinding', { unitId: u.id, callsign: u.callsign, missionId: u.mission.id, reason: emptyReason, cargoLost: false });
  }
  commitUnits(ctx, s.fleet.units.map((x) => (x.id === u.id ? unit : x)), { abortedMissions: aborted });
}
