/**
 * ENGINE 2: Sandworm & desert hazard.
 *
 * Owns: state.sandworm, state.hazard.
 * Publishes: HAZARD_THREAT_LEVEL_CHANGED, HAZARD_WORM_APPROACH, HAZARD_ZONE_EXPOSURE_CHANGED,
 *            HAZARD_LOCK_ENGAGED / RELEASED, HAZARD_FIELD_UPDATED, HAZARD_DECOY_CHANGED.
 *            HAZARD_ATMOSPHERE_CHANGED (hybrid data only: dust / heat band of the active real-weather dataset).
 * Consumes:  ENVIRONMENT_UPDATED (mode change: refresh the atmosphere and sensor wind noise now),
 *            SCENARIO_CHANGED (storm gain, incursion target, aggression), SPICE_REBALANCED
 *            (crawler positions changed, so the seismic picture is refreshed immediately),
 *            FLEET_DISPATCHED (hauler movement is audible to the sensor array),
 *            WATER_SCARCITY_CONSTRAINT (throttled cooling lowers crawler duty and signature),
 *            SPICE_ZONE_STATUS_CHANGED (crawlers parked or redeployed).
 */
import { mapToGrid } from '../pathfinder';
import { updateSandwormPrediction } from '../sandwormModel';
import type { EventBus, EventType, SimEvent } from '../events';
import type { AtmosphereLevel, AtmosphereState, EngineId, ExposureBand, HazardLock, SimulationState, ZoneExposure } from '../types';
import type { SimContext } from '../context';
import { round1 } from '../context';

export const BAND_FACTOR: Record<ExposureBand, number> = { CLEAR: 1, WATCH: 0.85, DANGER: 0.6, CRITICAL: 0.35 };
export const LOCK_DISTANCE = 10;
export const RELEASE_DISTANCE = 22;
export const RELEASE_CLEAR_TICKS = 3;

export function bandFor(distance: number): ExposureBand {
  if (distance < LOCK_DISTANCE) return 'CRITICAL';
  if (distance < 18) return 'DANGER';
  if (distance < 26) return 'WATCH';
  return 'CLEAR';
}

/** Haulers moving across open sand are audible to the seismic array. */
function fleetNoise(state: SimulationState) {
  return state.fleet.units
    .filter((u) => u.state === 'ENROUTE' || u.state === 'RETURNING')
    .map((u) => ({
      x: ((u.pos.x + 0.5) / 28) * 100,
      y: ((u.pos.y + 0.5) / 18) * 100,
      db: 46 + (u.cargoKg > 0 ? 8 : 0),
    }));
}

function runPrediction(ctx: SimContext, freezeWorms = false) {
  const s = ctx.state;
  return updateSandwormPrediction({
    cycle: s.cycle,
    scenario: s.scenario,
    zones: s.zones,
    harvesters: s.harvesters,
    sensors: s.sandworm.sensors,
    worms: s.sandworm.worms,
    thumperActive: s.sandworm.thumperActive,
    thumperLocation: s.sandworm.thumperLocation,
    forcedTargetZoneId: s.hazard.forcedTargetZoneId,
    aggression: s.scenarioConfig.wormAggression,
    extraSources: fleetNoise(s),
    freezeWorms,
    ...(s.environment ? { weather: s.environment.hazardForcing } : {}),
  });
}

function computeExposure(state: SimulationState): ZoneExposure[] {
  return state.zones.map((z) => {
    let nearest: string | null = null;
    let best = Infinity;
    for (const w of state.sandworm.worms) {
      const d = Math.hypot(w.x - z.x, w.y - z.y);
      if (d < best) {
        best = d;
        nearest = w.id;
      }
    }
    const band = bandFor(best);
    return { zoneId: z.id, band, nearestWormId: nearest, distance: round1(best), efficiencyFactor: BAND_FACTOR[band] };
  });
}

const LEVELS = ['NOMINAL', 'ELEVATED', 'HIGH', 'CRITICAL'] as const;
const BOUNDS = [32, 56, 78];

/** Announced threat level with 3-point hysteresis on the way down. */
export function debouncedLevel(prev: (typeof LEVELS)[number], index: number): (typeof LEVELS)[number] {
  let i = LEVELS.indexOf(prev);
  while (i < 3 && index >= BOUNDS[i]) i++;
  while (i > 0 && index < BOUNDS[i - 1] - 3) i--;
  return LEVELS[i];
}

function currentLock(state: SimulationState, zoneId: string): HazardLock | undefined {
  return state.hazard.locks.find((l) => l.zoneId === zoneId);
}

/** Re-evaluate exposure, locks and field events from the current worm positions. */
function evaluate(ctx: SimContext, prevExposure: ZoneExposure[], prevLevel: string | null) {
  const s = ctx.state;
  const exposure = computeExposure(s);
  const prevByZone = new Map(prevExposure.map((e) => [e.zoneId, e]));
  let locks = s.hazard.locks.map((l) => ({ ...l }));

  for (const e of exposure) {
    const zone = s.zones.find((z) => z.id === e.zoneId)!;
    const prev = prevByZone.get(e.zoneId);
    const prevBand: ExposureBand = prev?.band ?? 'CLEAR';

    if (prev && prevBand !== e.band) {
      const rising = ['CLEAR', 'WATCH', 'DANGER', 'CRITICAL'].indexOf(e.band) > ['CLEAR', 'WATCH', 'DANGER', 'CRITICAL'].indexOf(prevBand);
      if (rising && e.nearestWormId && (e.band === 'WATCH' || e.band === 'DANGER')) {
        const worm = s.sandworm.worms.find((w) => w.id === e.nearestWormId)!;
        const stepPerTick = Math.max(0.5, Math.min(2.4 * s.scenarioConfig.wormAggression, (worm.speedKmh / 35) * s.scenarioConfig.wormAggression));
        ctx.emit('HAZARD_WORM_APPROACH', 'sandworm', {
          wormId: worm.id,
          zoneId: zone.id,
          zoneName: zone.name,
          distance: e.distance,
          etaTicks: Math.max(1, Math.ceil((e.distance - LOCK_DISTANCE) / stepPerTick)),
        });
      }
      ctx.emit('HAZARD_ZONE_EXPOSURE_CHANGED', 'sandworm', {
        zoneId: zone.id,
        zoneName: zone.name,
        band: e.band,
        prev: prevBand,
        distance: e.distance,
        factor: e.efficiencyFactor,
      });
    }

    const lock = locks.find((l) => l.zoneId === zone.id);
    if (!lock && e.band === 'CRITICAL') {
      locks.push({ zoneId: zone.id, sinceTick: s.clock.tick, reason: 'WORM_PROXIMITY', manual: false, clearTicks: 0 });
      ctx.commit('sandworm', 'hazard', { ...s.hazard, zoneExposure: exposure, locks });
      ctx.emit('HAZARD_LOCK_ENGAGED', 'sandworm', {
        zoneId: zone.id,
        zoneName: zone.name,
        reason: `Shai-Hulud ${e.distance} units from plume (threshold ${LOCK_DISTANCE})`,
        distance: e.distance,
      });
    } else if (lock && !lock.manual) {
      if (e.distance >= RELEASE_DISTANCE) lock.clearTicks++;
      else lock.clearTicks = 0;
      if (lock.clearTicks >= RELEASE_CLEAR_TICKS) {
        locks = locks.filter((l) => l.zoneId !== zone.id);
        ctx.commit('sandworm', 'hazard', { ...s.hazard, zoneExposure: exposure, locks });
        ctx.emit('HAZARD_LOCK_RELEASED', 'sandworm', {
          zoneId: zone.id,
          zoneName: zone.name,
          reason: `Worm clear for ${RELEASE_CLEAR_TICKS} ticks (${e.distance} units)`,
        });
      }
    }
  }
  ctx.commit('sandworm', 'hazard', { ...s.hazard, zoneExposure: exposure, locks });

  const reported = s.hazard.reportedLevel;
  const level = debouncedLevel(reported, s.sandworm.threatIndex);
  if (prevLevel !== null && level !== reported) {
    ctx.commit('sandworm', 'hazard', { ...ctx.state.hazard, reportedLevel: level });
    ctx.emit('HAZARD_THREAT_LEVEL_CHANGED', 'sandworm', {
      level,
      prev: reported,
      index: s.sandworm.threatIndex,
      sector: s.sandworm.triangulatedSector,
      breachProbabilityPct: s.sandworm.breachProbabilityPct,
    });
  }
}

const ATMOSPHERE_LEVELS: AtmosphereLevel[] = ['NORMAL', 'ELEVATED', 'HIGH', 'SEVERE'];
const ATMOSPHERE_BOUNDS = [0.25, 0.5, 0.75];
const ATMOSPHERE_HYSTERESIS = 0.03;

/** Band of the worse of the two indices, with a small hysteresis on the way down so hourly data cannot flap it. */
export function atmosphereLevel(prev: AtmosphereLevel | undefined, index: number): AtmosphereLevel {
  let i = prev ? ATMOSPHERE_LEVELS.indexOf(prev) : 0;
  while (i < 3 && index >= ATMOSPHERE_BOUNDS[i]) i++;
  while (i > 0 && index < ATMOSPHERE_BOUNDS[i - 1] - ATMOSPHERE_HYSTERESIS) i--;
  return ATMOSPHERE_LEVELS[i];
}

/**
 * Mirror the active real-weather indices into hazard.atmosphere (and remove the key when no dataset is
 * active, so SIMULATED state never carries it). Nothing here touches worms.
 */
function syncAtmosphere(ctx: SimContext) {
  const s = ctx.state;
  const env = s.environment;
  const prev = s.hazard.atmosphere;
  if (!env) {
    if (prev) {
      const { atmosphere: _gone, ...rest } = s.hazard;
      void _gone;
      ctx.commit('sandworm', 'hazard', rest);
    }
    return;
  }
  const f = env.hazardForcing;
  const level = atmosphereLevel(prev?.level, Math.max(f.dustPotential, f.heatStress));
  const next: AtmosphereState = {
    level,
    dustPotential: f.dustPotential,
    heatStress: f.heatStress,
    windNoiseRms: f.windNoiseRms,
    sensorInterference: f.sensorInterference,
    datasetTime: env.datasetTime,
  };
  ctx.commit('sandworm', 'hazard', { ...s.hazard, atmosphere: next });
  if (level !== (prev?.level ?? 'NORMAL')) {
    ctx.emit('HAZARD_ATMOSPHERE_CHANGED', 'sandworm', {
      level,
      prev: prev?.level ?? 'NORMAL',
      dustPotential: f.dustPotential,
      heatStress: f.heatStress,
      windNoiseRms: f.windNoiseRms,
      sensorInterference: f.sensorInterference,
    });
  }
}

export function hazardTick(ctx: SimContext) {
  if (ctx.hazardMirror) return; // dormant: the relief-blind reference world computes hazard
  const s = ctx.state;
  syncAtmosphere(ctx);
  const prevExposure = s.hazard.zoneExposure;
  const prevLevel = s.sandworm.threatLevel;
  ctx.commit('sandworm', 'sandworm', runPrediction(ctx));
  evaluate(ctx, prevExposure, prevLevel);

  // Publish the field only when worms crossed a grid cell or changed agitation notably.
  const sig = s.sandworm.worms
    .map((w) => {
      const c = mapToGrid(w.x, w.y);
      return `${w.id}:${c.x},${c.y}:${Math.round(w.agitation / 10)}`;
    })
    .join('|');
  if (sig !== s.hazard.fieldSignature) {
    ctx.commit('sandworm', 'hazard', { ...s.hazard, fieldSignature: sig });
    ctx.emit('HAZARD_FIELD_UPDATED', 'sandworm', {
      worms: s.sandworm.worms.map((w) => ({ id: w.id, x: w.x, y: w.y, agitation: w.agitation })),
      peakCellRisk: Math.max(0, ...s.cellRisk),
    });
  }
}

// ---------------------------------------------------------------------------
// Commands (invoked by the orchestrator on behalf of operators)
// ---------------------------------------------------------------------------

export function setThumper(ctx: SimContext, active: boolean, location?: { x: number; y: number }) {
  if (ctx.hazardMirror) return;
  const s = ctx.state;
  const loc = active ? (location ?? s.sandworm.thumperLocation ?? { x: 86, y: 18 }) : null;
  const prevExposure = s.hazard.zoneExposure;
  // The decoy re-targets worms on the next movement step; sensors and threat refresh immediately.
  ctx.commit('sandworm', 'sandworm', {
    ...updateSandwormPrediction({
      cycle: s.cycle,
      scenario: s.scenario,
      zones: s.zones,
      harvesters: s.harvesters,
      sensors: s.sandworm.sensors,
      worms: s.sandworm.worms,
      thumperActive: active,
      thumperLocation: loc,
      forcedTargetZoneId: s.hazard.forcedTargetZoneId,
      aggression: s.scenarioConfig.wormAggression,
      extraSources: fleetNoise(s),
      freezeWorms: true,
    }),
  });
  ctx.emit('HAZARD_DECOY_CHANGED', 'sandworm', { active, x: loc?.x ?? null, y: loc?.y ?? null });
  evaluate(ctx, prevExposure, s.sandworm.threatLevel);
}

export function setManualLock(ctx: SimContext, zoneId: string, locked: boolean): boolean {
  if (ctx.hazardMirror) return false;
  const s = ctx.state;
  const zone = s.zones.find((z) => z.id === zoneId);
  if (!zone) return false;
  const existing = currentLock(s, zoneId);
  if (locked && !existing) {
    const exp = s.hazard.zoneExposure.find((e) => e.zoneId === zoneId);
    ctx.commit('sandworm', 'hazard', {
      ...s.hazard,
      locks: [...s.hazard.locks, { zoneId, sinceTick: s.clock.tick, reason: 'OPERATOR', manual: true, clearTicks: 0 }],
    });
    ctx.emit('HAZARD_LOCK_ENGAGED', 'sandworm', {
      zoneId,
      zoneName: zone.name,
      reason: 'Operator-ordered hazard lock',
      distance: exp?.distance ?? 0,
    });
    return true;
  }
  if (!locked && existing) {
    ctx.commit('sandworm', 'hazard', { ...s.hazard, locks: s.hazard.locks.filter((l) => l.zoneId !== zoneId) });
    ctx.emit('HAZARD_LOCK_RELEASED', 'sandworm', { zoneId, zoneName: zone.name, reason: 'Operator released hazard lock' });
    return true;
  }
  return false;
}

export function setForcedTarget(ctx: SimContext, zoneId: string | null) {
  ctx.commit('sandworm', 'hazard', { ...ctx.state.hazard, forcedTargetZoneId: zoneId });
}

export function registerHazardEngine(rawBus: EventBus<SimContext>) {
  // While relief is active this engine is dormant: every handler below is skipped, because the events that trigger them
  // (dispatches, pickups, water throttling) come from the relief world. The reference world's own hazard engine reacts to
  // ITS events, and the results are mirrored in (shared/engine/hazardMirror.ts).
  const bus = {
    subscribe: <T extends EventType>(type: T, engine: EngineId, fn: (event: SimEvent<T>, ctx: SimContext) => void) =>
      rawBus.subscribe(type, engine, (ev, ctx) => { if (!ctx.hazardMirror) fn(ev, ctx); }),
  };
  // A dataset was started or stopped: the atmosphere block and the sensor wind noise follow immediately.
  // Worms are not moved (freezeWorms), so switching data source never teleports or re-targets a creature.
  bus.subscribe('ENVIRONMENT_UPDATED', 'sandworm', (ev, ctx) => {
    // 'hourly' needs nothing (the per-tick sync covers it); 'mode-change' and 'dataset-unavailable' must act now.
    if (ev.payload.reason === 'hourly') return;
    syncAtmosphere(ctx);
    const prevExposure = ctx.state.hazard.zoneExposure;
    const prevLevel = ctx.state.sandworm.threatLevel;
    ctx.commit('sandworm', 'sandworm', runPrediction(ctx, true));
    evaluate(ctx, prevExposure, prevLevel);
  });

  bus.subscribe('SCENARIO_CHANGED', 'sandworm', (ev, ctx) => {
    const s = ctx.state;
    if (ev.payload.scenario === 'worm_incursion') {
      const zoneId = ev.payload.config.incursionZoneId;
      const zone = s.zones.find((z) => z.id === zoneId);
      if (zone) {
        setForcedTarget(ctx, zoneId);
        // Stage the lead worm on the approach vector, ~34 map units out from the targeted plume.
        const worms = s.sandworm.worms.map((w, i) =>
          i === 0
            ? {
                ...w,
                x: Math.min(95, Math.max(5, zone.x + (zone.x > 50 ? -30 : 30))),
                y: Math.min(94, Math.max(6, zone.y + (zone.y > 50 ? -16 : 16))),
                targetZoneId: zoneId,
              }
            : w,
        );
        ctx.commit('sandworm', 'sandworm', { ...s.sandworm, worms });
      }
    } else if (s.hazard.forcedTargetZoneId) {
      setForcedTarget(ctx, null);
    }
    const prevExposure = s.hazard.zoneExposure;
    ctx.commit('sandworm', 'sandworm', runPrediction(ctx));
    evaluate(ctx, prevExposure, s.sandworm.threatLevel);
  });

  bus.subscribe('SPICE_REBALANCED', 'sandworm', (_ev, ctx) => {
    const prevExposure = ctx.state.hazard.zoneExposure;
    const prevLevel = ctx.state.sandworm.threatLevel;
    ctx.commit('sandworm', 'sandworm', runPrediction(ctx, true));
    evaluate(ctx, prevExposure, prevLevel);
  });

  // Throttled cooling lowers crawler duty (spice engine recomputes signatures first), so the
  // seismic picture and threat index are refreshed straight away. Worms are not moved.
  const refreshSensors = (_ev: unknown, ctx: SimContext) => {
    const prevExposure = ctx.state.hazard.zoneExposure;
    const prevLevel = ctx.state.sandworm.threatLevel;
    ctx.commit('sandworm', 'sandworm', runPrediction(ctx, true));
    evaluate(ctx, prevExposure, prevLevel);
  };
  bus.subscribe('WATER_SCARCITY_CONSTRAINT', 'sandworm', refreshSensors);
  bus.subscribe('SPICE_ZONE_STATUS_CHANGED', 'sandworm', refreshSensors);

  bus.subscribe('FLEET_DISPATCHED', 'sandworm', (_ev, ctx) => {
    // Hauler engines are now audible; refresh sensors without moving worms.
    ctx.commit('sandworm', 'sandworm', runPrediction(ctx, true));
  });
}
