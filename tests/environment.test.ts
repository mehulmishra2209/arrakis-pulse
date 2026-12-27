import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  absoluteHumidityGm3,
  ABS_HUMIDITY_REFERENCE_GM3,
  applyPerturbation,
  datasetTimeAt,
  IDENTITY_PERTURBATION,
  REFERENCE_CONDITIONS,
  sampleSeries,
  saturationVapourPressureKpa,
  vapourPressureDeficitKpa,
  VPD_REFERENCE_KPA,
  waterForcingFor,
  type EnvSeries,
} from '../shared/engine/environment';
import { loadCatalog, validateDataset } from '../server/datasets';
import { buildFixtureFile } from '../scripts/make-fixture';

describe('atmospheric physics (FAO-56 / Tetens)', () => {
  it('saturation vapour pressure matches the FAO-56 Annex 2 table', () => {
    // FAO-56 Table 2.3: es = 2.338 kPa at 20 C, 4.243 at 30 C, 7.378 at 40 C
    expect(saturationVapourPressureKpa(20)).toBeCloseTo(2.338, 2);
    expect(saturationVapourPressureKpa(30)).toBeCloseTo(4.243, 2);
    expect(saturationVapourPressureKpa(40)).toBeCloseTo(7.378, 2);
  });
  it('absolute humidity matches the textbook value (20 C, 50 % RH is about 8.6 g/m3)', () => {
    expect(absoluteHumidityGm3(20, 50)).toBeCloseTo(8.64, 1);
  });
  it('VPD is zero at saturation and grows as the air dries', () => {
    expect(vapourPressureDeficitKpa(30, 100)).toBeCloseTo(0, 6);
    expect(vapourPressureDeficitKpa(30, 10)).toBeGreaterThan(vapourPressureDeficitKpa(30, 50));
  });
  it('factors are exactly 1 at the calibration point and move the right way', () => {
    const ref = waterForcingFor({ ...REFERENCE_CONDITIONS, precipMm: 0 });
    expect(ref.vaporatorFactor).toBeCloseTo(1, 3);
    expect(ref.evaporationFactor).toBeCloseTo(1, 3);
    const hotDry = waterForcingFor({ tempC: 44, rhPct: 8, precipMm: 0 });
    expect(hotDry.evaporationFactor).toBeGreaterThan(2);
    expect(hotDry.vaporatorFactor).toBeLessThan(0.8);
    const coolHumid = waterForcingFor({ tempC: 26, rhPct: 55, precipMm: 0 });
    expect(coolHumid.vaporatorFactor).toBeGreaterThan(1.2);
    expect(coolHumid.evaporationFactor).toBeLessThan(0.5);
    expect(VPD_REFERENCE_KPA).toBeGreaterThan(0);
    expect(ABS_HUMIDITY_REFERENCE_GM3).toBeGreaterThan(0);
  });
  it('factors are clamped to their documented limits', () => {
    expect(waterForcingFor({ tempC: -30, rhPct: 100, precipMm: 0 }).vaporatorFactor).toBe(0.1);
    expect(waterForcingFor({ tempC: 65, rhPct: 1, precipMm: 0 }).evaporationFactor).toBe(4);
  });
  it('rain becomes catchment inflow: 4 mm/h x 2000 m2 x 0.8 = 6400 L/h', () => {
    expect(waterForcingFor({ tempC: 30, rhPct: 25, precipMm: 4 }).rainfallLph).toBe(6400);
    expect(waterForcingFor({ tempC: 30, rhPct: 25, precipMm: -1 }).rainfallLph).toBe(0);
  });
});

describe('sampling and perturbation', () => {
  const series: EnvSeries = {
    time: ['2000-06-01T00:00:00Z', '2000-06-01T01:00:00Z', '2000-06-01T02:00:00Z'],
    tempC: [10, 20, 40], rhPct: [50, 40, 20], windKmh: [0, 10, 20], gustKmh: [0, 20, 40], precipMm: [0, 2, 0],
  };
  it('interpolates linearly between hourly samples and steps precipitation', () => {
    const a = sampleSeries(series, 0.5).weather;
    expect(a.tempC).toBeCloseTo(15, 9);
    expect(a.rhPct).toBeCloseTo(45, 9);
    expect(a.precipMm).toBe(0); // hour 0's rate, not an average
    expect(sampleSeries(series, 1.75).weather.precipMm).toBe(2);
  });
  it('wraps around at the end of the dataset and counts loops', () => {
    const r = sampleSeries(series, 3.5);
    expect(r.loops).toBe(1);
    expect(r.index).toBe(0);
    expect(datasetTimeAt(series, 3.5)).toBe('2000-06-01T00:30:00Z');
  });
  it('identity perturbation returns the same object; others change only what they should', () => {
    const w = sampleSeries(series, 1).weather;
    expect(applyPerturbation(w, IDENTITY_PERTURBATION)).toBe(w);
    const p = applyPerturbation(w, { tempOffsetC: 5, humidityScale: 0.5, precipScale: 3 });
    expect(p.tempC).toBe(25);
    expect(p.rhPct).toBe(20);
    expect(p.precipMm).toBe(6);
    expect(p.windKmh).toBe(w.windKmh);
  });
  it('perturbed humidity stays within 1..100 %', () => {
    const w = { tempC: 20, rhPct: 90, windKmh: 0, gustKmh: 0, precipMm: 0 };
    expect(applyPerturbation(w, { tempOffsetC: 0, humidityScale: 2, precipScale: 1 }).rhPct).toBe(100);
  });
});

describe('dataset validation (nothing is trusted)', () => {
  const ok = () => buildFixtureFile();
  it('accepts the shipped synthetic fixture and labels it a fixture', () => {
    const f = JSON.parse(fs.readFileSync('tests/fixtures/environment/synthetic-fixture-7d.json', 'utf8'));
    const ds = validateDataset(f);
    expect(ds.manifest.kind).toBe('fixture');
    expect(ds.manifest.title).toMatch(/^SYNTHETIC TEST FIXTURE/);
    expect(ds.series.time).toHaveLength(168);
    expect(ds.manifest.quality?.gapsFilled).toBe(0);
  });
  it('rejects a data/hash mismatch', () => {
    expect(() => validateDataset(buildFixtureFile({ badHash: true }))).toThrow(/sha256 mismatch/);
    const tampered = ok();
    (tampered.series.tempC as number[])[10] = 99;
    expect(() => validateDataset(tampered)).toThrow(/sha256 mismatch/);
  });
  it('rejects non-hourly or unordered timestamps', () => {
    expect(() => validateDataset(buildFixtureFile({ mutate: (s) => { s.time[5] = '2000-06-01T05:30:00Z'; } }))).toThrow(/hourly UTC|exactly 1 h/);
    expect(() => validateDataset(buildFixtureFile({ mutate: (s) => { [s.time[5], s.time[6]] = [s.time[6], s.time[5]]; } }))).toThrow(/exactly 1 h/);
  });
  it('rejects implausible values (wrong units are the usual cause)', () => {
    expect(() => validateDataset(buildFixtureFile({ mutate: (s) => { s.tempC[3] = 300; } }))).toThrow(/tempC\[3\].*plausible range/); // kelvin by mistake
    expect(() => validateDataset(buildFixtureFile({ mutate: (s) => { s.rhPct[7] = 140; } }))).toThrow(/rhPct\[7\]/);
  });
  it('interpolates short gaps (counted) but refuses long ones', () => {
    const short = validateDataset(buildFixtureFile({ mutate: (s) => { s.tempC[20] = null; s.tempC[21] = null; } }));
    expect(short.manifest.quality?.gapsFilled).toBe(2);
    expect(short.series.tempC[20]).toBeGreaterThan(Math.min(short.series.tempC[19], short.series.tempC[22]) - 1);
    expect(() => validateDataset(buildFixtureFile({ mutate: (s) => { for (let i = 30; i < 34; i++) s.rhPct[i] = null; } }))).toThrow(/gap of 4 h/);
    expect(() => validateDataset(buildFixtureFile({ mutate: (s) => { s.tempC[0] = null; } }))).toThrow(/start or end/);
  });
  it('never assumes unknown rain is zero', () => {
    expect(() => validateDataset(buildFixtureFile({ mutate: (s) => { s.precipMm[9] = null; } }))).toThrow(/precipMm: missing/);
  });
  it('keeps real and synthetic data distinguishable', () => {
    expect(() => validateDataset(buildFixtureFile({ kind: 'observation', sourceKind: 'fixture', title: 'Looks real but is not' }))).toThrow(/cannot have sourceKind "fixture"/);
    expect(() => validateDataset(buildFixtureFile({ kind: 'fixture', title: 'Plain title' }))).toThrow(/SYNTHETIC TEST FIXTURE/);
  });
  it('rejects non-https source links (they are rendered as links in the UI)', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'http://insecure.example/x', 'ftp://x.example/y']) {
      const f = ok(); (f.manifest as { sourceUrl: string }).sourceUrl = bad;
      expect(() => validateDataset(f)).toThrow(/schema/);
    }
  });
  it('rejects unknown fields and out-of-range coordinates', () => {
    const f = ok() as unknown as { manifest: Record<string, unknown> };
    f.manifest.extra = 1;
    expect(() => validateDataset(f)).toThrow(/schema/);
    const g = ok();
    g.manifest.region.lat = 120;
    expect(() => validateDataset(g)).toThrow(/schema/);
  });
  it('catalogue: fixtures load only from the fixture directory, real data only from the dataset directory', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-'));
    const real = path.join(tmp, 'real'); const fx = path.join(tmp, 'fx');
    fs.mkdirSync(real); fs.mkdirSync(fx);
    fs.writeFileSync(path.join(real, 'a-fixture-in-wrong-place.json'), JSON.stringify(buildFixtureFile({ id: 'wrong-place' })));
    fs.writeFileSync(path.join(real, 'bad.json'), '{not json');
    fs.writeFileSync(path.join(fx, 'good.json'), JSON.stringify(buildFixtureFile({ id: 'good-fixture' })));
    const none = loadCatalog([{ dir: real, fixtures: false }]);
    expect(none.datasets).toHaveLength(0);
    expect(none.rejected.map((r) => r.file).sort()).toEqual(['a-fixture-in-wrong-place.json', 'bad.json']);
    const withFx = loadCatalog([{ dir: real, fixtures: false }, { dir: fx, fixtures: true }]);
    expect(withFx.datasets.map((d) => d.manifest.id)).toEqual(['good-fixture']);
    expect(loadCatalog([{ dir: path.join(tmp, 'missing'), fixtures: false }]).datasets).toHaveLength(0);
  });
});
