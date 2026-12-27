/**
 * Builds a validated project dataset from the raw official-CDS ERA5 extract.
 *
 *   npm run data:build-cds -- --raw .cache/era5-cds/era5-cds-rub-al-khali-2025-07.raw.json
 *
 * Re-hashes the cached NetCDF file(s) when present and compares with the recorded SHA-256 (a mismatch aborts).
 * Writes datasets/<id>.json only for non-synthetic input. Never contacts the network, never touches credentials.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildDataset, rawSchema } from './lib/era5Cds';

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };

function main() {
  const rawPath = arg('raw');
  if (!rawPath) { console.error('usage: npm run data:build-cds -- --raw <file.raw.json> [--id <dataset-id>] [--out-dir <dir>]'); process.exit(2); }
  const rawJson = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
  const raw = rawSchema.parse(rawJson);
  const id = arg('id') ?? path.basename(rawPath).replace(/\.raw\.json$/, '');
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(id)) throw new Error(`bad dataset id "${id}"`);
  const outDir = path.resolve(arg('out-dir') ?? 'datasets');
  const cacheDir = path.dirname(path.resolve(rawPath));
  if (raw.synthetic && outDir === path.resolve('datasets')) throw new Error('refusing to write SYNTHETIC data into datasets/ (real-data directory)');

  const cached = (name: string) => [path.join(cacheDir, name), path.join(cacheDir, id + '.download'), path.join(cacheDir, id, name)].find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
  let rehashed = 0;
  for (const f of raw.files) {
    const p = cached(f.name);
    if (!p) continue;
    const h = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    if (h !== f.sha256) throw new Error(`${f.name}: cached file hash ${h} differs from the recorded ${f.sha256}`);
    rehashed++;
  }
  const { file, report, synthetic } = buildDataset(rawJson, id);
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `${id}.json`);
  fs.writeFileSync(out, JSON.stringify(file, null, 1) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), out)}  (${report.samples} hourly samples, ${(fs.statSync(out).size / 1024).toFixed(0)} KB)${synthetic ? '  [SYNTHETIC]' : ''}`);
  console.log(`  source: ${(file.manifest as { source: string }).source}`);
  console.log(`  node ${raw.grid.nodeLat} N ${raw.grid.nodeLon} E (target ${raw.grid.targetLat}, ${raw.grid.targetLon}); retrieved ${raw.retrievedAt}; cdsapi ${raw.cdsapiVersion}`);
  console.log(`  NetCDF files re-hashed: ${rehashed}/${raw.files.length}${rehashed === 0 ? ' (file not in cache; recorded hashes not re-checked)' : ' OK'}`);
  console.log(`  temperature ${report.tempRange[0].toFixed(1)}..${report.tempRange[1].toFixed(1)} C, RH ${report.rhRange[0].toFixed(0)}..${report.rhRange[1].toFixed(0)} %, wind max ${report.windMax.toFixed(1)} km/h, gust max ${report.gustMax.toFixed(1)} km/h, rain hours ${report.precipHours} (${report.precipTotalMm} mm)`);
  console.log(`  notes: negative precipitation clamped ${report.negativePrecipClamped}, RH computed >=100 % ${report.rhClampedAt100}, gust below mean wind ${report.gustBelowWindHours} h`);
  console.log(`  sha256 ${(file.manifest as { sha256: string }).sha256}`);
  console.log('Next: npm run data:verify');
}
try { main(); } catch (e) { console.error(`data:build-cds failed: ${e instanceof Error ? e.message : e}`); process.exit(1); }
