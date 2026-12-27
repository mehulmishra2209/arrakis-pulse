import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHmacSigner, sha256Hex } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import {
  DUST_DRY_RH_RANGE_PCT, HEAT_STRESS_RANGE_C, SENSOR_INTERFERENCE_GUST_KMH, WIND_NOISE_MAX_RMS, WIND_NOISE_RANGE_KMH,
  hazardForcingFor,
} from '../shared/engine/environment';
import type { EnvDataset } from '../shared/engine/environment';
import { atmosphereLevel } from '../shared/engine/engines/hazardEngine';
import { updateSandwormPrediction } from '../shared/engine/sandwormModel';
import { DEFAULT_THRESHOLDS } from '../server/liveData';
import { validateDataset } from '../server/datasets';
import { buildFixtureFile } from '../scripts/make-fixture';
import { runGolden } from '../scripts/golden-simulated';

const signer = createHmacSigner('hybrid-test-secret-0123456789');
const load = (f: string): EnvDataset => validateDataset(JSON.parse(fs.readFileSync(`tests/fixtures/environment/${f}.json`, 'utf8')));
const gale = () => load('synthetic-fixture-gale-3d');
const calm = () => load('synthetic-fixture-7d');
/** Same numbers as the gale fixture but labelled as reanalysis, so provenance classes can be checked. Test only. */
const galeReanalysis = (): EnvDataset =>
  validateDataset(buildFixtureFile({ id: 'test-gale-reanalysis', days: 3, gale: { from: 30, to: 36 }, kind: 'observation', sourceKind: 'reanalysis', title: 'Test dataset labelled as reanalysis (unit test only)' }));
const mk = (ds: EnvDataset[], restore?: ConstructorParameters<typeof Simulation>[0]['restore']) => new Simulation({ signer, strict: true, datasets: ds, restore });
const run = (sim: Simulation, n: number) => { for (let i = 0; i < n; i++) sim.tick(); };
const hash = (v: unknown) => sha256Hex(JSON.stringify(v));
/** Start the replay `h` dataset hours in. Tick = 15 min, so the gale (hours 30-35) begins 4*(30-h) ticks later. */
const GALE_START = '2000-06-01T00:00:00Z';
const atHour = (h: number) => new Date(Date.parse(GALE_START) + h * 3_600_000).toISOString().replace('.000Z', 'Z');

describe('SIMULATED mode is still the untouched baseline', () => {
  it('reproduces the frozen-baseline fingerprint byte for byte (300 scripted ticks, all five engines)', () => {
    const golden = JSON.parse(fs.readFileSync('tests/golden/simulated-baseline.json', 'utf8'));
    const now = runGolden(300);
    expect(now.stateSha256).toBe(golden.stateSha256);
    expect(now.eventsSha256).toBe(golden.eventsSha256);
  });
  it('carries no atmosphere block and no environment key, even with datasets registered', () => {
    const sim = mk([gale()]);
    run(sim, 40);
    expect('environment' in sim.state).toBe(false);
    expect('atmosphere' in sim.state.hazard).toBe(false);
    expect(sim.state.events.some((e) => e.type === 'HAZARD_ATMOSPHERE_CHANGED')).toBe(false);
  });
  it('registering datasets does not change the simulated run at all', () => {
    const a = mk([]); const b = mk([gale(), calm()]);
    run(a, 120); run(b, 120);
    expect(hash(b.state)).toBe(hash(a.state));
  });
});

describe('hazardForcingFor: documented ramps, exact at the boundaries', () => {
  const w = (o: Partial<{ tempC: number; rhPct: number; windKmh: number; gustKmh: number }> = {}) => ({ tempC: 30, rhPct: 30, windKmh: 10, gustKmh: 20, ...o });
  it('sensor wind noise: 0 up to the lower wind bound, the maximum at the upper bound, linear between', () => {
    const [lo, hi] = WIND_NOISE_RANGE_KMH;
    expect(hazardForcingFor(w({ windKmh: lo })).windNoiseRms).toBe(0);
    expect(hazardForcingFor(w({ windKmh: hi })).windNoiseRms).toBe(WIND_NOISE_MAX_RMS);
    expect(hazardForcingFor(w({ windKmh: 500 })).windNoiseRms).toBe(WIND_NOISE_MAX_RMS);
    expect(hazardForcingFor(w({ windKmh: (lo + hi) / 2 })).windNoiseRms).toBeCloseTo(WIND_NOISE_MAX_RMS / 2, 2);
  });
  it('sensor interference starts exactly at the gust threshold', () => {
    expect(hazardForcingFor(w({ gustKmh: SENSOR_INTERFERENCE_GUST_KMH - 0.1 })).sensorInterference).toBe(false);
    expect(hazardForcingFor(w({ gustKmh: SENSOR_INTERFERENCE_GUST_KMH })).sensorInterference).toBe(true);
  });
  it('the interference threshold is the live-weather storm threshold (one number, two places)', () => {
    expect(SENSOR_INTERFERENCE_GUST_KMH).toBe(DEFAULT_THRESHOLDS.stormGustKph);
  });
  it('dust needs BOTH strong gusts and dry air: a gale in humid air lifts no dust, dry calm air lifts none either', () => {
    expect(hazardForcingFor(w({ gustKmh: 90, rhPct: DUST_DRY_RH_RANGE_PCT[0] })).dustPotential).toBe(0);
    expect(hazardForcingFor(w({ gustKmh: 90, rhPct: 80 })).dustPotential).toBe(0);
    expect(hazardForcingFor(w({ gustKmh: 10, rhPct: 5 })).dustPotential).toBe(0);
    expect(hazardForcingFor(w({ gustKmh: 90, rhPct: 5 })).dustPotential).toBe(1);
  });
  it('heat stress: 0 at the lower bound, 1 at the upper, monotonic', () => {
    const [lo, hi] = HEAT_STRESS_RANGE_C;
    expect(hazardForcingFor(w({ tempC: lo })).heatStress).toBe(0);
    expect(hazardForcingFor(w({ tempC: hi })).heatStress).toBe(1);
    let prev = -1;
    for (let t = lo - 5; t <= hi + 5; t += 1) { const v = hazardForcingFor(w({ tempC: t })).heatStress; expect(v).toBeGreaterThanOrEqual(prev); prev = v; }
  });
  it('wind does not change the heat index and temperature does not change the dust or noise terms', () => {
    const base = hazardForcingFor(w());
    expect(hazardForcingFor(w({ windKmh: 60, gustKmh: 90 })).heatStress).toBe(base.heatStress);
    expect(hazardForcingFor(w({ tempC: 48 })).windNoiseRms).toBe(base.windNoiseRms);
  });
});

describe('atmosphereLevel hysteresis', () => {
  it('rises at the band edge and only falls once clearly below it', () => {
    expect(atmosphereLevel(undefined, 0.1)).toBe('NORMAL');
    expect(atmosphereLevel('NORMAL', 0.25)).toBe('ELEVATED');
    expect(atmosphereLevel('ELEVATED', 0.24)).toBe('ELEVATED'); // inside the 0.03 hysteresis band
    expect(atmosphereLevel('ELEVATED', 0.21)).toBe('NORMAL');
    expect(atmosphereLevel('NORMAL', 0.99)).toBe('SEVERE');
  });
});

describe('the worm model: real weather changes the sensors and never the creatures', () => {
  it('worms are identical with and without weather; sensors differ only by the documented terms', () => {
    const s = mk([]).state;
    const base = { cycle: s.cycle, scenario: s.scenario, zones: s.zones, harvesters: s.harvesters, sensors: s.sandworm.sensors, worms: s.sandworm.worms, thumperActive: false, thumperLocation: null };
    const plain = updateSandwormPrediction(base);
    const windy = updateSandwormPrediction({ ...base, weather: { windNoiseRms: 6, sensorInterference: true } });
    expect(windy.worms).toEqual(plain.worms);
    expect(windy.forecastTimeline.map((f) => f.baselinePct)).toEqual(plain.forecastTimeline.map((f) => f.baselinePct));
    windy.sensors.forEach((se, i) => {
      expect(se.rmsVibration).toBeGreaterThanOrEqual(plain.sensors[i].rmsVibration);
      // wind noise may push a sensor over the ALERT line; only every third sensor is ever flagged INTERFERENCE
      if (i % 3 === 0) expect(se.status).toBe('INTERFERENCE');
      else expect(['ONLINE', 'ALERT']).toContain(se.status);
    });
    expect(plain.sensors.some((se) => se.status === 'INTERFERENCE')).toBe(false);
  });
  it('the 30-minute risk timeline is the simulated drift curve: weather enters only through the current breach probability, never as a forecast', () => {
    const s = mk([]).state;
    const base = { cycle: s.cycle, scenario: s.scenario, zones: s.zones, harvesters: s.harvesters, sensors: s.sandworm.sensors, worms: s.sandworm.worms, thumperActive: false, thumperLocation: null };
    for (const weather of [undefined, { windNoiseRms: 9, sensorInterference: true }]) {
      const p = updateSandwormPrediction({ ...base, ...(weather ? { weather } : {}) });
      for (const f of p.forecastTimeline) {
        const expected = Math.round(Math.min(99, Math.max(2, p.breachProbabilityPct + 0.38 * f.offsetMin)) * 10) / 10;
        expect(f.riskPct).toBe(expected);
      }
    }
  });
  it('zero weather forcing equals no weather at all', () => {
    const s = mk([]).state;
    const base = { cycle: s.cycle, scenario: s.scenario, zones: s.zones, harvesters: s.harvesters, sensors: s.sandworm.sensors, worms: s.sandworm.worms, thumperActive: false, thumperLocation: null };
    expect(updateSandwormPrediction({ ...base, weather: { windNoiseRms: 0, sensorInterference: false } })).toEqual(updateSandwormPrediction(base));
  });
});

describe('REPLAY with a dust gale (synthetic fixture)', () => {
  it('atmosphere goes NORMAL → SEVERE during the gale, emits one event per band change, and the dust term falls back to zero afterwards', () => {
    const sim = mk([gale()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: atHour(28) });
    run(sim, 1);
    expect(sim.state.hazard.atmosphere?.level).toBe('NORMAL');
    const levels: string[] = [sim.state.hazard.atmosphere!.level];
    let interference = false;
    // The state keeps only the newest events, so collect them as they happen.
    const seen = new Map<number, string>();
    const collect = () => sim.state.events.filter((e) => e.type === 'HAZARD_ATMOSPHERE_CHANGED').forEach((e) => seen.set(e.seq, e.summary));
    collect();
    for (let i = 0; i < 60; i++) {
      sim.tick();
      collect();
      const a = sim.state.hazard.atmosphere!;
      if (a.level !== levels[levels.length - 1]) levels.push(a.level);
      if (a.sensorInterference) interference = true;
    }
    expect(levels.length).toBeGreaterThanOrEqual(3);
    expect(levels[0]).toBe('NORMAL');
    expect(levels).toContain('SEVERE');
    expect([...seen.values()].some((t) => /SEVERE/.test(t) && /sensor interference/.test(t))).toBe(true);
    expect(sim.state.hazard.atmosphere!.dustPotential).toBe(0); // the gale is over (heat stress from the afternoon sun may keep the band raised)
    expect(interference).toBe(true);
    expect(seen.size).toBe(levels.length - 1); // exactly one event per band change, none while the band holds
  });
  it('during the gale the INTERFERENCE flag is on exactly the sensors the storm scenario uses', () => {
    const sim = mk([gale()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: atHour(32) });
    run(sim, 2);
    const flagged = sim.state.sandworm.sensors.map((s) => s.status === 'INTERFERENCE');
    expect(flagged).toEqual(sim.state.sandworm.sensors.map((_, i) => i % 3 === 0));
  });
  it('worm positions are identical to a SIMULATED twin while the gale blows (worms never read weather)', () => {
    const a = mk([gale()]); const b = mk([gale()]);
    b.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: atHour(31) });
    for (let i = 0; i < 12; i++) {
      a.tick(); b.tick();
      expect(b.state.sandworm.worms).toEqual(a.state.sandworm.worms);
    }
    // ...while the sensors really did hear the wind.
    expect(b.state.sandworm.sensors.map((s) => s.rmsVibration)).not.toEqual(a.state.sandworm.sensors.map((s) => s.rmsVibration));
  });
  it('is deterministic: two runs of the same replay end in the identical state', () => {
    const go = () => { const s = mk([gale()]); s.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: atHour(26) }); run(s, 80); return s; };
    const x = go(); const y = go();
    expect(hash(x.state.hazard)).toBe(hash(y.state.hazard));
    expect(hash(x.state.sandworm)).toBe(hash(y.state.sandworm));
    expect(hash(x.state.environment)).toBe(hash(y.state.environment));
  });
  it('a calm fixture changes the atmosphere only slightly and never sets interference', () => {
    const sim = mk([calm()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-01T15:00:00Z' });
    run(sim, 24);
    expect(sim.state.hazard.atmosphere!.sensorInterference).toBe(false);
    expect(sim.state.sandworm.sensors.some((s) => s.status === 'INTERFERENCE')).toBe(false);
  });
  it('ENVIRONMENT_UPDATED is consumed by both the water and the hazard engine', () => {
    const sim = mk([calm()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    const ev = sim.state.events.find((e) => e.type === 'ENVIRONMENT_UPDATED')!;
    expect(ev.consumedBy).toEqual(expect.arrayContaining(['water', 'sandworm']));
  });
});

describe('HYBRID wind what-if', () => {
  it('wind scale 3 on a calm hour creates interference and noise; the scaled fields are SIMULATED and show the original', () => {
    const sim = mk([calm()]);
    sim.setEnvironment({ mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-01T12:00:00Z', perturbation: { windScale: 3 } });
    run(sim, 1);
    const f = (k: string) => sim.state.environment!.fields.find((x) => x.key === k)!;
    expect(f('gustKmh').provenance).toBe('SIMULATED');
    expect(f('gustKmh').value / f('gustKmh').observedValue!).toBeCloseTo(3, 1);
    expect(sim.state.hazard.atmosphere!.sensorInterference).toBe(true);
    expect(sim.state.hazard.atmosphere!.windNoiseRms).toBeGreaterThan(0);
  });
  it('REPLAY ignores a wind what-if, and an unused wind scale never appears in the stored perturbation', () => {
    const sim = mk([calm()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', perturbation: { windScale: 3 } });
    expect(sim.state.environment!.perturbation).toEqual({ tempOffsetC: 0, humidityScale: 1, precipScale: 1 });
    sim.setEnvironment({ mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', perturbation: { tempOffsetC: 5 } });
    expect(sim.state.environment!.perturbation).toEqual({ tempOffsetC: 5, humidityScale: 1, precipScale: 1 });
  });
  it('the wind scale is clamped to its limit', () => {
    const sim = mk([calm()]);
    sim.setEnvironment({ mode: 'HYBRID', datasetId: 'synthetic-fixture-7d', perturbation: { windScale: 99 } });
    expect(sim.state.environment!.perturbation.windScale).toBe(3);
  });
});

describe('provenance of hazard outputs', () => {
  const provOf = (sim: Simulation, path: string) => sim.state.environment!.hazardProvenance.find((p) => p.path === path)!.provenance;
  it('sandworms, sensors, threat, exposure and the risk timeline are always SIMULATED, whatever the dataset', () => {
    for (const ds of [calm(), galeReanalysis()]) {
      const sim = mk([ds]);
      sim.setEnvironment({ mode: 'REPLAY', datasetId: ds.manifest.id });
      for (const p of ['sandworm.worms', 'sandworm.sensors[].rmsVibration', 'sandworm.sensors[].status', 'sandworm.threatIndex', 'sandworm.forecastTimeline', 'hazard.zoneExposure']) {
        expect(provOf(sim, p)).toBe('SIMULATED');
      }
    }
  });
  it('no hazard output is ever labelled REANALYSIS, OBSERVED or PREDICTED (no real forecast, no worm observation)', () => {
    const sim = mk([galeReanalysis()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'test-gale-reanalysis' });
    for (const p of sim.state.environment!.hazardProvenance) expect(['SIMULATED', 'DERIVED']).toContain(p.provenance);
  });
  it('atmosphere indices are DERIVED from a real dataset, SIMULATED from a fixture or a what-if', () => {
    const real = mk([galeReanalysis()]); real.setEnvironment({ mode: 'REPLAY', datasetId: 'test-gale-reanalysis' });
    expect(provOf(real, 'hazard.atmosphere')).toBe('DERIVED');
    const fx = mk([gale()]); fx.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d' });
    expect(provOf(fx, 'hazard.atmosphere')).toBe('SIMULATED');
    const wi = mk([galeReanalysis()]); wi.setEnvironment({ mode: 'HYBRID', datasetId: 'test-gale-reanalysis', perturbation: { windScale: 2 } });
    expect(provOf(wi, 'hazard.atmosphere')).toBe('SIMULATED');
  });
  it('ERA5-style data: raw wind and gust are REANALYSIS and are consumed by the hazard engine only', () => {
    const sim = mk([galeReanalysis()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'test-gale-reanalysis' });
    for (const k of ['windKmh', 'gustKmh']) {
      const f = sim.state.environment!.fields.find((x) => x.key === k)!;
      expect(f.provenance).toBe('REANALYSIS');
      expect(f.usedBy).toEqual(['hazard']);
    }
    const dust = sim.state.environment!.fields.find((x) => x.key === 'dustPotential')!;
    expect(dust.basis).toMatch(/not a visibility forecast/);
  });
});

describe('lifecycle and restore', () => {
  it('Back to SIMULATED removes the atmosphere block and the interference flags at once', () => {
    const sim = mk([gale()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: atHour(32) });
    run(sim, 2);
    expect(sim.state.hazard.atmosphere).toBeDefined();
    sim.setEnvironment({ mode: 'SIMULATED' });
    expect('atmosphere' in sim.state.hazard).toBe(false);
    expect(sim.state.sandworm.sensors.some((s) => s.status === 'INTERFERENCE')).toBe(false);
  });
  it('an operator scenario still works on top of replayed weather', () => {
    const sim = mk([calm()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    sim.setScenario('coriolis_storm'); run(sim, 2);
    expect(sim.state.sandworm.sensors.some((s) => s.status === 'INTERFERENCE')).toBe(true);
    expect(sim.state.hazard.atmosphere).toBeDefined();
  });
  it('a persisted run resumes with an identical hazard state', () => {
    const a = mk([gale()]);
    a.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: atHour(29) });
    run(a, 9);
    const b = mk([gale()], JSON.parse(JSON.stringify(a.state)));
    run(a, 12); run(b, 12);
    expect(b.state.hazard).toEqual(a.state.hazard);
    expect(b.state.sandworm).toEqual(a.state.sandworm);
  });
  it('restoring without the dataset drops the atmosphere too, not just the environment', () => {
    const a = mk([gale()]);
    a.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-gale-3d', startTime: atHour(32) });
    run(a, 3);
    expect(a.state.hazard.atmosphere).toBeDefined();
    const b = mk([], JSON.parse(JSON.stringify(a.state)));
    expect('environment' in b.state).toBe(false);
    expect('atmosphere' in b.state.hazard).toBe(false);
  });
});
