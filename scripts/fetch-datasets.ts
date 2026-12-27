/**
 * Fetches REAL historical weather for the Rub' al Khali reference point and writes validated dataset files.
 *
 *   npm run data:fetch                                   # two default windows (July 2025, January 2025)
 *   npm run data:fetch -- --start 2025-03-01 --end 2025-03-14 --id rub-al-khali-2025-03
 *   npm run data:verify                                  # offline: re-validate every file in datasets/
 *
 * Source: Open-Meteo Historical Weather API (https://open-meteo.com/en/docs/historical-weather-api),
 * model=era5 (ECMWF ERA5 reanalysis, ~0.25 degrees). ERA5 is a physics model constrained by observations:
 * it is recorded as sourceKind "reanalysis", never as a station measurement.
 * Licence: CC BY 4.0, attribution required (see the manifest's attribution field). Free for non-commercial use.
 * Nothing here needs, stores or sends a credential.
 *
 * Needs outbound HTTPS to archive-api.open-meteo.com. It was NOT run in the development sandbox (no access);
 * run it on your own machine and commit the resulting small files in datasets/.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../shared/engine/crypto';
import { LIVE_SITES } from '../server/liveData';
import { loadCatalog, validateDataset } from '../server/datasets';

const ENDPOINT = 'https://archive-api.open-meteo.com/v1/archive';
const HOURLY = ['temperature_2m', 'relative_humidity_2m', 'wind_speed_10m', 'wind_gusts_10m', 'precipitation', 'vapour_pressure_deficit'];
const EXPECT_UNITS: Record<string, string> = { temperature_2m: '°C', relative_humidity_2m: '%', wind_speed_10m: 'km/h', wind_gusts_10m: 'km/h', precipitation: 'mm' };
const OUT_DIR = path.resolve('datasets');

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function fetchWindow(id: string, start: string, end: string) {
  const site = LIVE_SITES.find((s) => s.id === 'rub-al-khali')!;
  const url = new URL(ENDPOINT);
  url.search = new URLSearchParams({
    latitude: String(site.lat), longitude: String(site.lon), start_date: start, end_date: end,
    hourly: HOURLY.join(','), models: 'era5', timezone: 'UTC', wind_speed_unit: 'kmh', temperature_unit: 'celsius', precipitation_unit: 'mm',
  }).toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(45_000), headers: { 'User-Agent': 'arrakis-pulse-dataset-fetch/1.0' } });
  const body = (await res.json().catch(() => null)) as null | { error?: boolean; reason?: string; hourly?: Record<string, Array<number | string | null>>; hourly_units?: Record<string, string>; latitude?: number; longitude?: number; elevation?: number };
  if (!res.ok || !body || body.error || !body.hourly) throw new Error(`HTTP ${res.status}: ${body?.reason ?? 'no data in response'}`);
  for (const [k, u] of Object.entries(EXPECT_UNITS)) {
    if (body.hourly_units?.[k] !== u) throw new Error(`unexpected unit for ${k}: "${body.hourly_units?.[k]}" (expected "${u}")`);
  }
  const h = body.hourly;
  const toZ = (t: string) => (t.length === 16 ? `${t}:00Z` : t.endsWith('Z') ? t : `${t}Z`);
  const series = {
    time: (h.time as string[]).map(toZ),
    tempC: h.temperature_2m as Array<number | null>,
    rhPct: h.relative_humidity_2m as Array<number | null>,
    windKmh: h.wind_speed_10m as Array<number | null>,
    gustKmh: h.wind_gusts_10m as Array<number | null>,
    precipMm: h.precipitation as Array<number | null>,
  };
  const n = series.time.length;
  const manifest = {
    id,
    title: `ERA5 reanalysis, Rub' al Khali (${start} to ${end})`,
    kind: 'observation' as const,
    sourceKind: 'reanalysis' as const,
    source: 'Open-Meteo Historical Weather API, model=era5 (ECMWF ERA5 reanalysis, ~0.25 deg)',
    sourceUrl: 'https://open-meteo.com/en/docs/historical-weather-api',
    license: 'CC BY 4.0 (free for non-commercial use)',
    attribution: 'Weather data by Open-Meteo.com (https://open-meteo.com/); contains modified Copernicus Climate Change Service information (ERA5)',
    retrievedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    region: { name: "Rub' al Khali (Empty Quarter), Arabian Peninsula", lat: site.lat, lon: site.lon },
    start: series.time[0], end: series.time[n - 1], sampleCount: n,
    variables: [
      { key: 'tempC', unit: '°C', sourceName: 'temperature_2m' }, { key: 'rhPct', unit: '%', sourceName: 'relative_humidity_2m' },
      { key: 'windKmh', unit: 'km/h', sourceName: 'wind_speed_10m' }, { key: 'gustKmh', unit: 'km/h', sourceName: 'wind_gusts_10m' },
      { key: 'precipMm', unit: 'mm/h', sourceName: 'precipitation' },
    ],
    sha256: sha256Hex(JSON.stringify(series)),
  };
  const file = { manifest, series };
  const ds = validateDataset(JSON.parse(JSON.stringify(file))); // exactly what the server will do on load

  // Independent cross-check of this project's own VPD maths against the provider's vapour_pressure_deficit.
  const { vapourPressureDeficitKpa } = await import('../shared/engine/environment');
  const ref = h.vapour_pressure_deficit as Array<number | null> | undefined;
  let maxDiff = NaN;
  if (ref) { maxDiff = 0; ds.series.tempC.forEach((t, i) => { const r = ref[i]; if (r != null) maxDiff = Math.max(maxDiff, Math.abs(vapourPressureDeficitKpa(t, ds.series.rhPct[i]) - r)); }); }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, `${id}.json`);
  fs.writeFileSync(out, JSON.stringify(file, null, 1) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), out)}  (${n} hourly samples, ${(fs.statSync(out).size / 1024).toFixed(0)} KB, grid cell ${body.latitude}N ${body.longitude}E, elevation ${body.elevation ?? '?'} m)`);
  console.log(`  sha256 ${manifest.sha256}`);
  console.log(`  gaps interpolated: ${ds.manifest.quality?.gapsFilled}`);
  console.log(Number.isNaN(maxDiff) ? '  VPD cross-check: provider value not returned' : `  VPD cross-check vs provider: max |difference| = ${maxDiff.toFixed(3)} kPa`);
  const T = ds.series.tempC; const RH = ds.series.rhPct;
  console.log(`  temperature ${Math.min(...T).toFixed(1)}..${Math.max(...T).toFixed(1)} °C, humidity ${Math.min(...RH).toFixed(0)}..${Math.max(...RH).toFixed(0)} %, rain hours ${ds.series.precipMm.filter((v) => v > 0).length}`);
}

async function main() {
  if (process.argv.includes('--verify')) {
    const cat = loadCatalog([{ dir: OUT_DIR, fixtures: false }]);
    // Provenance channel is derived from the manifest's own sourceUrl, so a redistributor can never pass as the official CDS.
    const channel = (u: string) => (new URL(u).hostname === 'cds.climate.copernicus.eu' ? 'OFFICIAL Copernicus CDS' : new URL(u).hostname.endsWith('open-meteo.com') ? 'THIRD-PARTY redistribution (Open-Meteo)' : `other (${new URL(u).hostname})`);
    for (const d of cat.datasets) console.log(`OK    ${d.manifest.id}  ${d.manifest.start} → ${d.manifest.end}  ${d.manifest.sourceKind}  [${channel(d.manifest.sourceUrl)}]  sha256 ${d.manifest.sha256.slice(0, 16)}…  gaps filled ${d.manifest.quality?.gapsFilled}`);
    for (const r of cat.rejected) console.log(`FAIL  ${r.file}: ${r.error}`);
    if (!cat.datasets.length && !cat.rejected.length) console.log('No dataset files yet. Run `npm run data:fetch` on a machine with internet access.');
    process.exit(cat.rejected.length ? 1 : 0);
  }
  const start = arg('start'); const end = arg('end');
  const windows = start && end
    ? [{ id: arg('id') ?? `rub-al-khali-${start}`, start, end }]
    : [{ id: 'rub-al-khali-2025-07', start: '2025-07-01', end: '2025-07-14' }, { id: 'rub-al-khali-2025-01', start: '2025-01-01', end: '2025-01-14' }];
  let failed = 0;
  for (const w of windows) {
    if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(w.id) || !/^\d{4}-\d{2}-\d{2}$/.test(w.start) || !/^\d{4}-\d{2}-\d{2}$/.test(w.end)) { console.error(`bad arguments for ${w.id}`); failed++; continue; }
    try { await fetchWindow(w.id, w.start, w.end); } catch (e) { failed++; console.error(`FAILED ${w.id}: ${e instanceof Error ? e.message : e}`); }
  }
  process.exit(failed ? 1 : 0);
}
void main();
