import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createHmacSigner } from '../shared/engine/crypto';
import { Simulation } from '../shared/engine/simulation';
import type { EnvDataset } from '../shared/engine/environment';
import { validateDataset } from '../server/datasets';
import { buildFixtureFile } from '../scripts/make-fixture';
import { runGolden } from '../scripts/golden-simulated';

const signer = createHmacSigner('hybrid-test-secret-0123456789');
const fixture = (): EnvDataset => validateDataset(JSON.parse(fs.readFileSync('tests/fixtures/environment/synthetic-fixture-7d.json', 'utf8')));
/** Test-only dataset that is *labelled* as a reanalysis observation so provenance classes can be checked. Never shipped. */
const labelledObs = (mutate?: (s: Record<string, Array<number | string | null>>) => void): EnvDataset =>
  validateDataset(buildFixtureFile({ id: 'test-labelled-obs', kind: 'observation', sourceKind: 'reanalysis', title: 'Test dataset labelled as reanalysis (unit test only)', mutate }));
const mk = (ds: EnvDataset[], restore?: ConstructorParameters<typeof Simulation>[0]['restore']) => new Simulation({ signer, strict: true, datasets: ds, restore });
const run = (sim: Simulation, n: number) => { for (let i = 0; i < n; i++) sim.tick(); };
const r1 = (v: number) => Math.round(v * 10) / 10;

describe('SIMULATED mode is the untouched baseline', () => {
  it('reproduces the frozen-baseline fingerprint byte for byte (300 scripted ticks, all five engines)', () => {
    const golden = JSON.parse(fs.readFileSync('tests/golden/simulated-baseline.json', 'utf8'));
    const now = runGolden(300);
    expect(now.stateSha256).toBe(golden.stateSha256);
    expect(now.eventsSha256).toBe(golden.eventsSha256);
    expect(now.ledgerBlocks).toBe(golden.ledgerBlocks);
    expect(now.eventCount).toBe(golden.eventCount);
  });
  it('has no environment key at all, even with datasets registered', () => {
    const sim = mk([fixture()]);
    run(sim, 20);
    expect('environment' in sim.state).toBe(false);
    expect(JSON.stringify(sim.state)).not.toContain('"environment"');
    expect(sim.state.water.breakdown).not.toHaveProperty('rainfallLph');
  });
  it('registering datasets does not change simulated behaviour', () => {
    const a = mk([]); const b = mk([fixture()]);
    run(a, 60); run(b, 60);
    expect(JSON.stringify(b.state)).toBe(JSON.stringify(a.state));
  });
});

describe('REPLAY drives the Water engine from the dataset', () => {
  it('applies the dataset-derived factors to vaporator yield and evaporation (formula checked, not just "different")', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-01T15:00:00Z' }); // hot, dry
    run(sim, 2);
    const s = sim.state; const f = s.environment!.forcing; const bd = s.water.breakdown;
    expect(f.evaporationFactor).toBeGreaterThan(1.5);
    expect(f.vaporatorFactor).toBeLessThan(1);
    expect(bd.vaporatorsLph).toBe(r1(240 * (s.water.policy.vaporatorBoostPct / 100) * f.vaporatorFactor));
    expect(bd.evaporationLossLph).toBe(r1((34 + Math.sin(s.cycle * 0.3) * 4) * f.evaporationFactor));
    expect(bd.rainfallLph).toBe(0);
  });
  it('a hot dry afternoon yields less water than a cool humid night, same policy and scenario', () => {
    const net = (start: string) => { const sim = mk([fixture()]); sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: start }); run(sim, 1); return sim.state.water.netBalanceLph; };
    expect(net('2000-06-01T03:00:00Z')).toBeGreaterThan(net('2000-06-01T15:00:00Z') + 40);
  });
  it('a rain event adds catchment inflow to the mass balance and the reservoirs', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-05T04:00:00Z' }); // hour 100: 4 mm/h
    const before = sim.state.water.totalReserveL;
    run(sim, 2);
    expect(sim.state.water.breakdown.rainfallLph).toBe(6400);
    expect(sim.state.water.inflowLph).toBeGreaterThan(6400);
    expect(sim.state.water.totalReserveL).toBeGreaterThan(before);
  });
  it('is deterministic: same dataset and start give a byte-identical state', () => {
    const go = () => { const s = mk([fixture()]); s.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' }); run(s, 80); return JSON.stringify(s.state); };
    expect(go()).toBe(go());
  });
  it('advances through the dataset at 15 minutes per tick and publishes one hourly event per hour', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    const seen: string[] = [];
    sim.bus.subscribe('ENVIRONMENT_UPDATED', 'water', (e) => { seen.push(`${e.payload.reason}@${e.payload.datasetTime}`); });
    run(sim, 8);
    expect(sim.state.environment!.datasetTime).toBe('2000-06-01T02:00:00Z');
    expect(seen).toEqual(['hourly@2000-06-01T01:00:00Z', 'hourly@2000-06-01T02:00:00Z']);
  });
  it('loops the dataset when it runs out and says so', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-07T23:00:00Z' });
    run(sim, 8);
    expect(sim.state.environment!.loops).toBe(1);
    expect(sim.state.environment!.datasetTime).toBe('2000-06-01T01:00:00Z');
  });
  it('switching back to SIMULATED removes the environment and its forcing', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    run(sim, 4);
    sim.setEnvironment({ mode: 'SIMULATED' });
    expect('environment' in sim.state).toBe(false);
    run(sim, 2);
    expect(sim.state.water.breakdown).not.toHaveProperty('rainfallLph');
  });
  it('keeps operator scenarios working on top of replayed weather', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '2000-06-01T09:00:00Z' });
    run(sim, 2); const calm = sim.state.water.breakdown.evaporationLossLph;
    sim.setScenario('drought'); run(sim, 1);
    expect(sim.state.water.breakdown.evaporationLossLph).toBeGreaterThan(calm * 5); // drought's 760 L/h base x weather factor
    expect(sim.state.environment).toBeDefined();
  });
});

describe('provenance: observed, derived, simulated and predicted stay distinguishable', () => {
  const field = (sim: Simulation, key: string) => sim.state.environment!.fields.find((f) => f.key === key)!;
  it('REPLAY of reanalysis data: raw values REANALYSIS (never OBSERVED), physics DERIVED', () => {
    const sim = mk([labelledObs()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'test-labelled-obs' });
    for (const k of ['tempC', 'rhPct', 'precipMm', 'windKmh', 'gustKmh']) expect(field(sim, k).provenance).toBe('REANALYSIS');
    for (const k of ['vpdKpa', 'absHumidityGm3', 'vaporatorFactor', 'evaporationFactor', 'rainfallLph']) expect(field(sim, k).provenance).toBe('DERIVED');
    expect(field(sim, 'tempC').basis).toMatch(/reanalysis/);
    expect(field(sim, 'windKmh').usedBy).toEqual(['hazard']); // wind drives the Hazard engine only, not Water
  });
  it('HYBRID what-if: altered fields become SIMULATED and keep the observed value; untouched fields stay OBSERVED', () => {
    const sim = mk([labelledObs()]);
    sim.setEnvironment({ mode: 'HYBRID', datasetId: 'test-labelled-obs', startTime: '2000-06-01T09:00:00Z', perturbation: { tempOffsetC: 6 } });
    const t = field(sim, 'tempC');
    expect(t.provenance).toBe('SIMULATED');
    expect(t.value - t.observedValue!).toBeCloseTo(6, 1);
    expect(field(sim, 'rhPct').provenance).toBe('REANALYSIS');
    expect(field(sim, 'rhPct').observedValue).toBeUndefined();
    // a value calculated from a what-if input is no longer calculated from real data
    expect(field(sim, 'vpdKpa').provenance).toBe('SIMULATED');
    expect(field(sim, 'vpdKpa').basis).toMatch(/what-if/);
  });
  it('REPLAY ignores any perturbation (observations are never silently altered)', () => {
    const sim = mk([labelledObs()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'test-labelled-obs', perturbation: { tempOffsetC: 10 } });
    expect(sim.state.environment!.perturbation).toEqual({ tempOffsetC: 0, humidityScale: 1, precipScale: 1 });
    expect(field(sim, 'tempC').provenance).toBe('REANALYSIS');
  });
  it('only instrument data is called OBSERVED: a station dataset gets OBSERVED, a reanalysis never does', () => {
    const station = validateDataset(buildFixtureFile({ id: 'test-station-obs', kind: 'observation', sourceKind: 'station', title: 'Test dataset labelled as station (unit test only)' }));
    const sim = mk([station]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'test-station-obs' });
    expect(field(sim, 'tempC').provenance).toBe('OBSERVED');
    const sim2 = mk([labelledObs()]);
    sim2.setEnvironment({ mode: 'REPLAY', datasetId: 'test-labelled-obs' });
    expect(sim2.state.environment!.fields.some((f) => f.provenance === 'OBSERVED')).toBe(false);
  });
  it('a synthetic fixture can never present itself as OBSERVED or DERIVED', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    const provs = new Set(sim.state.environment!.fields.map((f) => f.provenance));
    expect(provs.has('OBSERVED')).toBe(false);
    expect(provs.has('DERIVED')).toBe(false);
    expect(sim.state.environment!.note).toMatch(/NOT real observations/);
    expect(sim.state.environment!.dataset.kind).toBe('fixture');
  });
  it('labels the water outputs: forecast PREDICTED, cisterns and allocation SIMULATED', () => {
    const sim = mk([labelledObs()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'test-labelled-obs' });
    const wp = Object.fromEntries(sim.state.environment!.waterProvenance.map((p) => [p.path, p.provenance]));
    expect(wp['water.forecast']).toBe('PREDICTED');
    expect(wp['water.reservoirs']).toBe('SIMULATED');
    expect(wp['water.allocation']).toBe('SIMULATED');
    expect(wp['water.breakdown.evaporationLossLph']).toBe('DERIVED');
  });
});

describe('HYBRID branches from the same observations', () => {
  it('a heat offset raises evaporation and lowers vaporator yield versus plain REPLAY; zero rain scale removes rain', () => {
    const base = mk([labelledObs()]); const hot = mk([labelledObs()]);
    const cfg = { datasetId: 'test-labelled-obs', startTime: '2000-06-05T04:00:00Z' } as const;
    base.setEnvironment({ mode: 'REPLAY', ...cfg });
    hot.setEnvironment({ mode: 'HYBRID', ...cfg, perturbation: { tempOffsetC: 8, humidityScale: 0.5, precipScale: 0 } });
    run(base, 2); run(hot, 2);
    expect(hot.state.environment!.forcing.evaporationFactor).toBeGreaterThan(base.state.environment!.forcing.evaporationFactor);
    expect(hot.state.environment!.forcing.vaporatorFactor).toBeLessThan(base.state.environment!.forcing.vaporatorFactor);
    expect(base.state.water.breakdown.rainfallLph).toBe(6400);
    expect(hot.state.water.breakdown.rainfallLph).toBe(0);
    expect(hot.state.water.netBalanceLph).toBeLessThan(base.state.water.netBalanceLph);
  });
  it('perturbation values are clamped to their documented limits', () => {
    const sim = mk([labelledObs()]);
    sim.setEnvironment({ mode: 'HYBRID', datasetId: 'test-labelled-obs', perturbation: { tempOffsetC: 500, humidityScale: 0, precipScale: 1e9 } });
    expect(sim.state.environment!.perturbation).toEqual({ tempOffsetC: 15, humidityScale: 0.2, precipScale: 10 });
  });
});

describe('no look-ahead: the forecast is persistence, never future data', () => {
  it('two datasets identical up to now but different afterwards give identical state and forecast', () => {
    const a = labelledObs();
    const b = labelledObs((s) => { for (let i = 40; i < 168; i++) { s.tempC[i] = 20; s.rhPct[i] = 90; s.precipMm[i] = 9; } });
    expect(a.manifest.sha256).not.toBe(b.manifest.sha256);
    const sa = mk([a]); const sb = mk([b]);
    sa.setEnvironment({ mode: 'REPLAY', datasetId: 'test-labelled-obs' });
    sb.setEnvironment({ mode: 'REPLAY', datasetId: 'test-labelled-obs' });
    run(sa, 80); run(sb, 80); // 20 simulated hours; the datasets differ only from hour 40
    expect(sb.state.water.forecast).toEqual(sa.state.water.forecast);
    expect(JSON.stringify(sb.state.water)).toBe(JSON.stringify(sa.state.water));
  });
});

describe('commands and restore are safe', () => {
  it('rejects unknown datasets and out-of-range start times without side effects', () => {
    const sim = mk([fixture()]);
    const events = sim.state.events.length;
    expect(() => sim.setEnvironment({ mode: 'REPLAY', datasetId: 'nope' })).toThrow(/Unknown dataset/);
    expect(() => sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: '1999-01-01T00:00:00Z' })).toThrow(/startTime/);
    expect(() => sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d', startTime: 'garbage' })).toThrow(/startTime/);
    expect(sim.state.events.length).toBe(events);
    expect('environment' in sim.state).toBe(false);
  });
  it('a persisted REPLAY state resumes exactly where it left off', () => {
    const a = mk([fixture()]);
    a.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    run(a, 13);
    const copy = JSON.parse(JSON.stringify(a.state));
    const b = mk([fixture()], copy);
    run(a, 9); run(b, 9);
    expect(b.state.environment).toEqual(a.state.environment);
    expect(b.state.water.breakdown).toEqual(a.state.water.breakdown);
  });
  it('restoring against a missing dataset falls back to SIMULATED instead of replaying unverifiable data', () => {
    const a = mk([fixture()]);
    a.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    run(a, 5);
    const b = mk([], JSON.parse(JSON.stringify(a.state)));
    expect('environment' in b.state).toBe(false);
    expect(b.state.events.some((e) => e.type === 'ENVIRONMENT_UPDATED' && /dataset-unavailable/.test(e.summary + JSON.stringify(e)))).toBe(true);
  });
  it('restoring against a dataset whose content hash changed is also refused', () => {
    const a = mk([labelledObs()]);
    a.setEnvironment({ mode: 'REPLAY', datasetId: 'test-labelled-obs' });
    run(a, 5);
    const changed = labelledObs((s) => { s.tempC[3] = 41; });
    const b = mk([changed], JSON.parse(JSON.stringify(a.state)));
    expect('environment' in b.state).toBe(false);
  });
  it('reset returns to the SIMULATED baseline', () => {
    const sim = mk([fixture()]);
    sim.setEnvironment({ mode: 'REPLAY', datasetId: 'synthetic-fixture-7d' });
    run(sim, 3);
    sim.reset();
    expect('environment' in sim.state).toBe(false);
  });
});
