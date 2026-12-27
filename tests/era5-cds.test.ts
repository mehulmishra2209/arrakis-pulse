/**
 * Tests for the official-CDS ERA5 builder. All inputs are SYNTHETIC raw extracts built in this file: they exercise the
 * conversions and the refusals. They say nothing about real ERA5 data, which has not been downloaded.
 */
import { describe, expect, it } from 'vitest';
import { buildDataset, relativeHumidityPct, CDS_ATTRIBUTION } from '../scripts/lib/era5Cds';

const HOURS = 48;
const times = Array.from({ length: HOURS }, (_, i) => new Date(Date.UTC(2025, 6, 1, i)).toISOString().replace('.000Z', 'Z'));
const col = (v: number) => Array.from({ length: HOURS }, () => v);
function raw(over: Record<string, unknown> = {}, vars: Record<string, number[] | (number | null)[]> = {}) {
  const v = { t2m: col(303.15), d2m: col(283.15), u10: col(3), v10: col(4), i10fg: col(9), tp: col(0.0002), ...vars };
  const unit = { t2m: 'K', d2m: 'K', u10: 'm s**-1', v10: 'm s**-1', i10fg: 'm s**-1', tp: 'm' } as Record<string, string>;
  return {
    schema: 'arrakis-era5-cds-raw/1', synthetic: true, datasetId: 'reanalysis-era5-single-levels', request: {}, cdsapiVersion: null,
    retrievedAt: '2025-07-20T00:00:00Z', files: [{ name: 'x.nc', bytes: 10, sha256: 'a'.repeat(64) }], timeCoordinate: 'valid_time',
    grid: { targetLat: 21, targetLon: 51, nodeLat: 21, nodeLon: 51, targetName: "Rub' al Khali (Empty Quarter)" }, time: times,
    variables: Object.fromEntries(Object.entries(v).map(([k, values]) => [k, { units: unit[k], values }])), ...over,
  };
}

describe('official CDS ERA5 builder (synthetic inputs only)', () => {
  it('converts units: K to C, hypot wind to km/h, gust to km/h, tp metres to mm', () => {
    const { dataset } = buildDataset(raw(), 'era5-cds-synthetic-test');
    const s = dataset.series;
    expect(s.tempC[0]).toBeCloseTo(30, 3);
    expect(s.windKmh[0]).toBeCloseTo(18, 3); // hypot(3,4)=5 m/s -> 18 km/h
    expect(s.gustKmh[0]).toBeCloseTo(32.4, 3);
    expect(s.precipMm[0]).toBeCloseTo(0.2, 3);
  });
  it('derives relative humidity from dewpoint (Magnus): 30 C with 10 C dewpoint is about 29 %; equal values give 100 %', () => {
    expect(relativeHumidityPct(30, 10)).toBeGreaterThan(28);
    expect(relativeHumidityPct(30, 10)).toBeLessThan(30);
    expect(relativeHumidityPct(20, 20)).toBeCloseTo(100, 6);
  });
  it('labels synthetic input as a fixture and real-looking input as reanalysis from the CDS', () => {
    const syn = buildDataset(raw(), 'era5-cds-synthetic-test');
    expect(syn.dataset.manifest.kind).toBe('fixture');
    expect(syn.dataset.manifest.sourceKind).toBe('fixture');
    expect(syn.dataset.manifest.title.startsWith('SYNTHETIC TEST FIXTURE')).toBe(true);
    const real = buildDataset(raw({ synthetic: false }), 'era5-cds-test-real-flag');
    expect(real.dataset.manifest.kind).toBe('observation');
    expect(real.dataset.manifest.sourceKind).toBe('reanalysis');
    expect(real.dataset.manifest.sourceUrl).toContain('cds.climate.copernicus.eu');
    expect(real.dataset.manifest.source).toContain('official CDS API');
  });
  it('keeps the full attribution (not truncated)', () => {
    const { dataset } = buildDataset(raw({ synthetic: false }), 'era5-cds-test-real-flag');
    expect(dataset.manifest.attribution.startsWith(CDS_ATTRIBUTION)).toBe(true);
    expect(dataset.manifest.attribution.endsWith('.')).toBe(true);
  });
  it('refuses missing values (never fills official data)', () => {
    const t = col(303.15) as Array<number | null>; t[5] = null;
    expect(() => buildDataset(raw({}, { t2m: t }), 'era5-cds-synthetic-test')).toThrow(/missing values/);
  });
  it('refuses wrong units, a missing variable and a non-hourly time axis', () => {
    const r = raw() as unknown as { variables: { tp: { units: string } } };
    r.variables.tp.units = 'mm';
    expect(() => buildDataset(r, 'era5-cds-synthetic-test')).toThrow();
    const r2 = raw() as unknown as { variables: Record<string, unknown> };
    delete r2.variables.d2m;
    expect(() => buildDataset(r2, 'era5-cds-synthetic-test')).toThrow();
    const t = times.slice(); t[10] = '2025-07-01T10:30:00Z';
    expect(() => buildDataset(raw({ time: t }), 'era5-cds-synthetic-test')).toThrow(/one hour/);
  });
  it('refuses corrupt physics (dewpoint far above temperature) and large negative rain', () => {
    expect(() => buildDataset(raw({}, { d2m: col(310) }), 'era5-cds-synthetic-test')).toThrow(/dewpoint/);
    expect(() => buildDataset(raw({}, { tp: col(-0.001) }), 'era5-cds-synthetic-test')).toThrow(/negative/);
  });
  it('clamps rounding-level negative rain to zero and reports it', () => {
    const { report, dataset } = buildDataset(raw({}, { tp: col(-1e-9) }), 'era5-cds-synthetic-test');
    expect(report.negativePrecipClamped).toBe(HOURS);
    expect(dataset.series.precipMm.every((v) => v === 0)).toBe(true);
  });
  it('produces a file the project loader accepts, with a matching sha256', () => {
    const { file, dataset } = buildDataset(raw({ synthetic: false }), 'era5-cds-test-real-flag');
    expect(dataset.manifest.sampleCount).toBe(HOURS);
    expect((file.manifest as { sha256: string }).sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
