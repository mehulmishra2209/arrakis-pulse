import type {
  HarvesterUnit,
  SandwormEntity,
  SandwormPrediction,
  ScenarioPreset,
  SeismicSensor,
  SpiceZone,
  ThreatLevel,
} from './types';

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function logistic(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/** Background seismic energy (wind, settling dunes, idle crawler hum) that is not worm sign. */
const AMBIENT_NOISE_FLOOR = 8;

export function classifyThreatLevel(index: number): ThreatLevel {
  if (index >= 78) return 'CRITICAL';
  if (index >= 56) return 'HIGH';
  if (index >= 32) return 'ELEVATED';
  return 'NOMINAL';
}

export function updateSandwormPrediction(params: {
  cycle: number;
  scenario: ScenarioPreset;
  zones: SpiceZone[];
  harvesters: HarvesterUnit[];
  sensors: SeismicSensor[];
  worms: SandwormEntity[];
  thumperActive: boolean;
  thumperLocation: { x: number; y: number } | null;
  /** When set, worms home in on this zone (worm_incursion scenario). */
  forcedTargetZoneId?: string | null;
  /** Multiplier on worm agitation and pursuit speed. */
  aggression?: number;
  /** Additional acoustic sources (e.g. moving haulers) that the seismic array can hear. */
  extraSources?: Array<{ x: number; y: number; db: number }>;
  /** Recompute sensors and threat without advancing worm positions (used for event-driven refreshes). */
  freezeWorms?: boolean;
  /**
   * Real-weather forcing (hybrid mode). Applies ONLY to the measurement environment of the seismic
   * sensors: extra wind noise and an interference flag. Worm movement and agitation never read it.
   */
  weather?: { windNoiseRms: number; sensorInterference: boolean };
}): SandwormPrediction {
  const {
    cycle,
    scenario,
    zones,
    harvesters,
    sensors,
    worms,
    thumperActive,
    thumperLocation,
    forcedTargetZoneId = null,
    aggression = 1,
    extraSources = [],
    freezeWorms = false,
    weather,
  } = params;

  const forcedZone = forcedTargetZoneId ? zones.find((z) => z.id === forcedTargetZoneId) : undefined;
  const stormGain = scenario === 'coriolis_storm' ? 1.24 : 1.0;
  const faultGain = scenario === 'harvester_fault' ? 1.32 : 1.0;

  // Move sandworms smoothly toward highest vibration centroid or thumper decoy
  const updatedWorms: SandwormEntity[] = freezeWorms ? worms : worms.map((worm, idx) => {
    let targetX = worm.x;
    let targetY = worm.y;
    let targetZoneId: string | null = null;

    if (thumperActive && thumperLocation) {
      targetX = thumperLocation.x;
      targetY = thumperLocation.y;
    } else if (forcedZone && idx === 0) {
      // Incursion: the lead worm homes on the targeted zone whether or not crawlers are still working it.
      targetX = forcedZone.x;
      targetY = forcedZone.y;
      targetZoneId = forcedZone.id;
    } else {
      // Find loudest active harvester cluster
      let maxSignal = -1;
      // Worms only pursue vibration they can actually sense; beyond the detection radius they patrol.
      const detectRadius = 10 * aggression;
      for (const h of harvesters) {
        if (h.state === 'IDLE') continue;
        if (Math.hypot(h.x - worm.x, h.y - worm.y) > detectRadius) continue;
        const dist = Math.hypot(h.x - worm.x, h.y - worm.y) + 8;
        const signal = (h.vibrationDb * (h.state === 'FAULT' ? 1.45 : 1.0)) / dist;
        if (signal > maxSignal) {
          maxSignal = signal;
          targetX = h.x;
          targetY = h.y;
          targetZoneId = h.zoneId;
        }
      }
      if (maxSignal < 0) {
        // Patrol orbit in deep desert
        const angle = cycle * 0.08 + idx * 2.1;
        targetX = 50 + Math.cos(angle) * 11;
        targetY = 50 + Math.sin(angle) * 8;
      }
    }

    const dx = targetX - worm.x;
    const dy = targetY - worm.y;
    const dist = Math.hypot(dx, dy);
    const step = dist > 1.5 ? Math.min(2.4 * aggression, (worm.speedKmh / 35) * aggression * (thumperActive ? 1.1 : 1.0)) : 0.4;
    const nextX = clamp(worm.x + (dist > 0.01 ? (dx / dist) * step : 0), 5, 95);
    const nextY = clamp(worm.y + (dist > 0.01 ? (dy / dist) * step : 0), 6, 94);
    const headingDeg = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;

    const localVibration = harvesters.reduce((acc, h) => {
      if (h.state === 'IDLE') return acc;
      const d = Math.hypot(h.x - nextX, h.y - nextY);
      return acc + (h.vibrationDb * 0.19) / (1 + d * 0.1);
    }, 0) + extraSources.reduce((acc, src) => acc + (src.db * 0.12) / (1 + Math.hypot(src.x - nextX, src.y - nextY) * 0.1), 0);

    const agitation = clamp(
      (16 + localVibration * stormGain * faultGain) * aggression * (thumperActive ? 0.72 : 1.0),
      8,
      99,
    );

    return {
      ...worm,
      x: Math.round(nextX * 10) / 10,
      y: Math.round(nextY * 10) / 10,
      headingDeg: Math.round(headingDeg),
      speedKmh: Math.round(clamp(28 + agitation * 0.48, 22, 84)),
      depthM: Math.round(clamp(48 - agitation * 0.42, 2, 46)),
      agitation: Math.round(agitation),
      targetZoneId,
    };
  });

  // Update seismic sensors using inverse-distance vibration + worm proximity + deterministic micro-jitter
  const updatedSensors: SeismicSensor[] = sensors.map((sensor, sIdx) => {
    let acousticEnergy = 0;

    for (const h of harvesters) {
      if (h.state === 'IDLE') continue;
      const d = Math.hypot(h.x - sensor.x, h.y - sensor.y);
      const zone = zones.find((z) => z.id === h.zoneId);
      const drumFactor = zone ? zone.seismicSensitivity : 1.0;
      acousticEnergy += (h.vibrationDb * 0.14 * drumFactor) / (1 + d * 0.09);
    }

    let closestWormDist = Infinity;
    let closestBearing = sensor.bearingDeg;
    for (const w of updatedWorms) {
      const d = Math.hypot(w.x - sensor.x, w.y - sensor.y);
      acousticEnergy += (w.agitation * 0.34) / (1 + d * 0.08);
      if (d < closestWormDist) {
        closestWormDist = d;
        closestBearing = ((Math.atan2(w.y - sensor.y, w.x - sensor.x) * 180) / Math.PI + 360) % 360;
      }
    }

    for (const src of extraSources) {
      const d = Math.hypot(src.x - sensor.x, src.y - sensor.y);
      acousticEnergy += (src.db * 0.1) / (1 + d * 0.09);
    }

    if (thumperActive && thumperLocation) {
      const td = Math.hypot(thumperLocation.x - sensor.x, thumperLocation.y - sensor.y);
      acousticEnergy += 14 / (1 + td * 0.1);
    }

    const jitter = Math.sin(cycle * 0.7 + sIdx * 1.9) * 3.2;
    const rms = clamp(acousticEnergy * stormGain + jitter + (weather ? weather.windNoiseRms : 0), 4, 99);
    const dominantHz = Math.round(clamp(7 + rms * 0.31 + Math.cos(cycle + sIdx) * 1.8, 5, 42) * 10) / 10;

    const status: SeismicSensor['status'] =
      (scenario === 'coriolis_storm' || weather?.sensorInterference) && sIdx % 3 === 0
        ? 'INTERFERENCE'
        : rms >= 64
          ? 'ALERT'
          : 'ONLINE';

    const history = [...sensor.history.slice(-23), Math.round(rms * 10) / 10];

    return {
      ...sensor,
      rmsVibration: Math.round(rms * 10) / 10,
      dominantHz,
      bearingDeg: Math.round(closestBearing),
      status,
      history,
    };
  });

  // Aggregate acoustic-seismic hazard prediction
  const peakSensor = Math.max(...updatedSensors.map((s) => s.rmsVibration));
  const meanSensor =
    updatedSensors.reduce((sum, s) => sum + s.rmsVibration, 0) / updatedSensors.length;
  const maxAgitation = Math.max(...updatedWorms.map((w) => w.agitation));

  // Compute nearest worm-to-active-harvester distance
  let minWormHarvesterDist = 999;
  let nearestZoneSector = 'SECTOR-01';
  for (const w of updatedWorms) {
    for (const h of harvesters) {
      if (h.state === 'IDLE') continue;
      const d = Math.hypot(w.x - h.x, w.y - h.y);
      if (d < minWormHarvesterDist) {
        minWormHarvesterDist = d;
        const z = zones.find((zn) => zn.id === h.zoneId);
        if (z) nearestZoneSector = z.sector;
      }
    }
  }

  const proximityPressure = clamp(100 - minWormHarvesterDist * 1.9, 0, 100);
  const rawThreat =
    peakSensor * 0.34 +
    meanSensor * 0.22 +
    maxAgitation * 0.24 +
    proximityPressure * 0.2 -
    AMBIENT_NOISE_FLOOR -
    (thumperActive ? 14 : 0);

  const threatIndex = Math.round(clamp(rawThreat, 6, 99));
  const threatLevel = classifyThreatLevel(threatIndex);

  // Logistic breach probability model
  const breachProbabilityPct = Math.round(
    clamp(logistic((threatIndex - 58) / 11.5) * 100, 1, 99) * 10,
  ) / 10;

  // Triangulated bearing from sensor weighted centroid
  let sinSum = 0;
  let cosSum = 0;
  for (const s of updatedSensors) {
    const rad = (s.bearingDeg * Math.PI) / 180;
    sinSum += Math.sin(rad) * s.rmsVibration;
    cosSum += Math.cos(rad) * s.rmsVibration;
  }
  const triangulatedBearingDeg = Math.round(
    ((Math.atan2(sinSum, cosSum) * 180) / Math.PI + 360) % 360,
  );

  // Estimate ETA if worm is approaching active harvesters
  const leadWorm = updatedWorms[0];
  const estimatedEtaSec =
    minWormHarvesterDist < 45 && leadWorm
      ? Math.max(18, Math.round((minWormHarvesterDist * 1.8) / Math.max(0.3, leadWorm.speedKmh / 45)))
      : null;

  const harmonicResonanceFactor =
    Math.round((1 + (harvesters.filter((h) => h.state === 'HARVESTING').length * 0.08)) * 100) / 100;

  // 30-minute predictive horizon (every 5 min)
  const forecastTimeline = [0, 5, 10, 15, 20, 25, 30].map((offsetMin) => {
    const drift =
      (thumperActive ? -0.42 : 0.38) * offsetMin +
      (scenario === 'coriolis_storm' ? 0.22 * offsetMin : 0);
    const riskPct = Math.round(clamp(breachProbabilityPct + drift, 2, 99) * 10) / 10;
    const baselinePct = Math.round(clamp(32 + offsetMin * 0.45, 5, 90) * 10) / 10;
    return { offsetMin, riskPct, baselinePct };
  });

  return {
    threatIndex,
    threatLevel,
    breachProbabilityPct,
    estimatedEtaSec,
    triangulatedBearingDeg,
    triangulatedSector: nearestZoneSector,
    harmonicResonanceFactor,
    thumperActive,
    thumperLocation,
    forecastTimeline,
    worms: updatedWorms,
    sensors: updatedSensors,
  };
}
