/**
 * Converts the raw output of scripts/cds/fetch_era5_cds.py (official Copernicus CDS ERA5 values, in the file's own
 * units) into this project's dataset format, and records the provenance honestly.
 *
 * Pure functions: no network, no clock (retrievedAt comes from the raw file). Every conversion is documented:
 *   tempC    = t2m - 273.15                                  (K -> degC)
 *   rhPct    = 100 * es(d2m) / es(t2m), Magnus (Alduchov and Eskridge 1996: 6.1094 hPa, 17.625, 243.04 degC), clamped 0..100
 *              DERIVED from temperature and dewpoint; ERA5 does not supply relative humidity as a variable.
 *   windKmh  = hypot(u10, v10) * 3.6                         (m/s -> km/h)
 *   gustKmh  = i10fg * 3.6                                   (instantaneous 10 m gust, m/s -> km/h)
 *   precipMm = tp * 1000                                     (m accumulated over the preceding hour -> mm per hour)
 */
import { z } from 'zod';
import { sha256Hex } from '../../shared/engine/crypto';
import { validateDataset } from '../../server/datasets';
import type { EnvDataset } from '../../shared/engine/environment';

const num = z.number().finite().nullable();
const variable = (units: string) => z.object({ units: z.string(), longName: z.string().optional(), values: z.array(num) }).refine((v) => v.units.replace(/\s/g, '') === units.replace(/\s/g, ''), { message: `units must be ${units}` });

export const rawSchema = z
  .object({
    schema: z.literal('arrakis-era5-cds-raw/1'),
    synthetic: z.boolean(),
    datasetId: z.literal('reanalysis-era5-single-levels'),
    request: z.record(z.string(), z.unknown()),
    cdsapiVersion: z.string().nullable(),
    retrievedAt: z.string(),
    files: z.array(z.object({ name: z.string(), bytes: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).min(1),
    timeCoordinate: z.enum(['valid_time', 'time']),
    grid: z.object({ targetLat: z.number(), targetLon: z.number(), nodeLat: z.number(), nodeLon: z.number(), targetName: z.string() }),
    time: z.array(z.string()),
    variables: z.object({
      t2m: variable('K'), d2m: variable('K'), u10: variable('m s**-1'), v10: variable('m s**-1'), i10fg: variable('m s**-1'), tp: variable('m'),
    }),
  })
  .strict();
export type RawEra5 = z.infer<typeof rawSchema>;

export const CDS_SOURCE = 'Copernicus Climate Change Service (C3S) Climate Data Store, ERA5 hourly data on single levels (official CDS API)';
export const CDS_URL = 'https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels';
export const CDS_LICENSE = 'Licence to use Copernicus Products, accepted by the account holder in the CDS. Confirm current terms on the dataset page.';
export const CDS_ATTRIBUTION = 'Generated using Copernicus Climate Change Service information. Neither the European Commission nor ECMWF is responsible for any use of it. Hersbach et al. (2023), DOI 10.24381/cds.adbb2d47';

const es = (c: number) => 6.1094 * Math.exp((17.625 * c) / (243.04 + c)); // hPa
export const relativeHumidityPct = (tC: number, tdC: number) => Math.max(0, Math.min(100, (100 * es(tdC)) / es(tC)));
const r3 = (v: number) => Math.round(v * 1000) / 1000;

export interface BuildReport { samples: number; tempRange: [number, number]; rhRange: [number, number]; windMax: number; gustMax: number; precipHours: number; precipTotalMm: number; negativePrecipClamped: number; rhClampedAt100: number; gustBelowWindHours: number }

export function buildDataset(rawIn: unknown, id: string): { file: { manifest: Record<string, unknown>; series: Record<string, unknown> }; dataset: EnvDataset; report: BuildReport; synthetic: boolean } {
  const raw = rawSchema.parse(rawIn);
  const n = raw.time.length;
  for (const [k, v] of Object.entries(raw.variables)) if (v.values.length !== n) throw new Error(`${k}: ${v.values.length} values for ${n} timestamps`);
  const toZ = (t: string) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(t) ? t : (() => { throw new Error(`bad timestamp "${t}"`); })());
  const time = raw.time.map(toZ);
  for (let i = 1; i < n; i++) if (Date.parse(time[i]) - Date.parse(time[i - 1]) !== 3_600_000) throw new Error(`time[${i}] is not exactly one hour after time[${i - 1}]`);
  for (const [k, v] of Object.entries(raw.variables)) if (v.values.some((x) => x === null)) throw new Error(`${k}: contains missing values; this builder never fills gaps in official data. Re-download or choose another window.`);
  const V = (k: keyof RawEra5['variables']) => raw.variables[k].values as number[];

  let negClamped = 0, rh100 = 0, gustLow = 0;
  const tempC: number[] = [], rhPct: number[] = [], windKmh: number[] = [], gustKmh: number[] = [], precipMm: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = V('t2m')[i] - 273.15, td = V('d2m')[i] - 273.15;
    if (td > t + 0.5) throw new Error(`hour ${i}: dewpoint ${td.toFixed(2)} C exceeds temperature ${t.toFixed(2)} C; data look corrupt`);
    const rhRaw = (100 * es(td)) / es(t);
    if (rhRaw >= 100) rh100++;
    tempC.push(r3(t));
    rhPct.push(r3(relativeHumidityPct(t, td)));
    const w = Math.hypot(V('u10')[i], V('v10')[i]) * 3.6;
    windKmh.push(r3(w));
    const g = V('i10fg')[i] * 3.6;
    if (g + 1e-9 < w) gustLow++;
    gustKmh.push(r3(g));
    const p = V('tp')[i] * 1000;
    if (p < 0) { if (p < -0.01) throw new Error(`hour ${i}: precipitation ${p} mm is negative beyond rounding`); negClamped++; }
    precipMm.push(r3(Math.max(0, p)));
  }
  const series = { time, tempC, rhPct, windKmh, gustKmh, precipMm };
  const synthetic = raw.synthetic;
  const year = time[0].slice(0, 4);
  const manifest = {
    id,
    title: `${synthetic ? 'SYNTHETIC TEST FIXTURE ' : ''}ERA5 reanalysis (Copernicus CDS), ${raw.grid.targetName} (${time[0].slice(0, 10)} to ${time[n - 1].slice(0, 10)})`,
    kind: synthetic ? ('fixture' as const) : ('observation' as const),
    sourceKind: synthetic ? ('fixture' as const) : ('reanalysis' as const),
    source: synthetic ? 'SYNTHETIC TEST FIXTURE shaped like official CDS output; NOT REAL DATA' : CDS_SOURCE,
    sourceUrl: CDS_URL,
    license: CDS_LICENSE,
    attribution: `${CDS_ATTRIBUTION}. Modified: unit conversion, relative humidity derived from dewpoint, nearest grid node ${raw.grid.nodeLat} N ${raw.grid.nodeLon} E (${year}).`.slice(0, 300),
    retrievedAt: raw.retrievedAt === 'unknown' ? '1970-01-01T00:00:00Z' : raw.retrievedAt,
    region: { name: `${raw.grid.targetName}, ERA5 grid node ${raw.grid.nodeLat.toFixed(2)} N ${raw.grid.nodeLon.toFixed(2)} E`, lat: raw.grid.nodeLat, lon: raw.grid.nodeLon },
    start: time[0], end: time[n - 1], sampleCount: n,
    variables: [
      { key: 'tempC', unit: '°C', sourceName: '2m_temperature (K converted)' },
      { key: 'rhPct', unit: '%', sourceName: 'derived: 2m_dewpoint_temperature + 2m_temperature (Magnus)' },
      { key: 'windKmh', unit: 'km/h', sourceName: 'hypot(10m u, 10m v) converted from m/s' },
      { key: 'gustKmh', unit: 'km/h', sourceName: 'instantaneous_10m_wind_gust converted from m/s' },
      { key: 'precipMm', unit: 'mm/h', sourceName: 'total_precipitation (m per hour) converted to mm' },
    ],
    sha256: sha256Hex(JSON.stringify(series)),
  };
  const file = { manifest, series };
  const dataset = validateDataset(JSON.parse(JSON.stringify(file)));
  const mm = (a: number[]): [number, number] => [Math.min(...a), Math.max(...a)];
  return {
    file, dataset, synthetic,
    report: { samples: n, tempRange: mm(tempC), rhRange: mm(rhPct), windMax: Math.max(...windKmh), gustMax: Math.max(...gustKmh), precipHours: precipMm.filter((v) => v > 0).length, precipTotalMm: r3(precipMm.reduce((a, b) => a + b, 0)), negativePrecipClamped: negClamped, rhClampedAt100: rh100, gustBelowWindHours: gustLow },
  };
}
