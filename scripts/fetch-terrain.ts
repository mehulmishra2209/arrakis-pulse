/**
 * Builds a REAL terrain-relief dataset from the Copernicus DEM GLO-30 for the Rub' al Khali reference window.
 *
 *   npm run terrain:fetch -- --plan                    # offline: print the tiles and URLs, download nothing
 *   npm run terrain:fetch                              # download the tiles, summarise, write datasets/terrain/<id>.json
 *   npm run terrain:fetch -- --ranged                  # RECOMMENDED: read only the needed window by HTTP range requests (no whole tiles)
 *   npm run terrain:fetch -- --tile-dir ./my-tiles     # use GeoTIFF tiles you already downloaded
 *   npm run terrain:fetch -- --cross-check-dir ./srtm  # also compare against SRTM .hgt files (report only)
 *   npm run terrain:verify                             # offline: re-validate every file in datasets/terrain
 *
 * Source: Copernicus DEM GLO-30 (30 m digital SURFACE model, TanDEM-X 2011-2015), public AWS bucket
 * copernicus-dem-30m (anonymous access). Horizontal CRS EPSG:4326, vertical datum EGM2008, heights in metres.
 * The licence and the exact attribution wording must be re-checked by you before you redistribute anything.
 *
 * Nothing here needs, stores or sends a credential. The whole tile is downloaded into the git-ignored cache
 * (.cache/terrain) so that its SHA-256 can be recorded; the dataset file itself is small (about 15 kB).
 *
 * This was NOT run against the real servers in the development sandbox (outbound access to the hosts is
 * blocked there). Fixture-based tests cover the pipeline; real-data verification is pending until you run it.
 * A tile that is missing (HTTP 404) may be one that is withheld from the public GLO-30 set: see the "tile list"
 * link in https://copernicus-dem-30m.s3.amazonaws.com/readme.html.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../shared/engine/crypto';
import { canonicalLayersJson } from '../shared/engine/terrainRelief';
import { LIVE_SITES } from '../server/liveData';
import { loadTerrainCatalog, validateTerrainDataset, MAX_NODATA_FRACTION } from '../server/terrainDatasets';
import { openRemoteTile, readTile, readTileFromTiff } from './lib/geotiffTiles';
import type { TileMeta } from './lib/geotiffTiles';
import { compareLayers, parseHgt, summariseWindow, tilesForWindow, windowAround } from './lib/terrainPipeline';
import type { Raster } from './lib/terrainPipeline';

const BUCKET = 'https://copernicus-dem-30m.s3.amazonaws.com';
const OUT_DIR = path.resolve('datasets/terrain');
const CACHE_DIR = path.resolve('.cache/terrain');
const MAX_TILE_BYTES = 400_000_000;
export const ATTRIBUTION =
  '© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved. Produced using Copernicus WorldDEM-30; adapted: block statistics per 2.5 km cell.';
export const LICENSE = 'Copernicus DEM licence (free of charge, attribution required). Confirm the current terms at https://spacedata.copernicus.eu before redistributing.';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function download(name: string): Promise<string> {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const file = path.join(CACHE_DIR, `${name}.tif`);
  if (fs.existsSync(file)) return file;
  const url = `${BUCKET}/${name}/${name}.tif`;
  const res = await fetch(url, { signal: AbortSignal.timeout(600_000), headers: { 'User-Agent': 'arrakis-pulse-terrain-fetch/1.0' } });
  if (res.status === 404) throw new Error(`${name}: HTTP 404. The tile may be withheld from the public GLO-30 set, or the naming differs. See ${BUCKET}/readme.html`);
  if (!res.ok || !res.body) throw new Error(`${name}: HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_TILE_BYTES) throw new Error(`${name}: ${len} bytes exceeds the ${MAX_TILE_BYTES} byte cap`);
  const tmp = `${file}.part`;
  const out = fs.createWriteStream(tmp);
  let got = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    got += chunk.byteLength;
    if (got > MAX_TILE_BYTES) { out.destroy(); fs.rmSync(tmp, { force: true }); throw new Error(`${name}: download exceeded the size cap`); }
    out.write(chunk);
  }
  await new Promise<void>((r, j) => out.end((e: Error | null | undefined) => (e ? j(e) : r())));
  fs.renameSync(tmp, file);
  return file;
}

const fileSha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function verify() {
  const cat = loadTerrainCatalog([{ dir: OUT_DIR, fixtures: false }]);
  for (const r of cat.rejected) console.log(`FAIL ${r.file}: ${r.error}`);
  for (const d of cat.datasets) {
    const m = d.manifest;
    let tileNote = m.tiles.some((t) => t.hashScope === 'window-raster') ? 'hashes cover the window pixels read by range request (whole tiles were not downloaded)' : 'tile files not in cache (cannot re-hash; run terrain:fetch to rebuild)';
    const cached = m.tiles.filter((t) => (t.hashScope ?? 'tile-file') === 'tile-file' && fs.existsSync(path.join(CACHE_DIR, `${t.name}.tif`)));
    if (cached.length) {
      const bad = cached.filter((t) => fileSha(path.join(CACHE_DIR, `${t.name}.tif`)) !== t.sha256);
      if (bad.length) { console.log(`FAIL ${m.id}: cached tile hash differs for ${bad.map((b) => b.name).join(', ')}`); process.exitCode = 1; continue; }
      tileNote = `${cached.length}/${m.tiles.length} cached tile(s) re-hashed OK`;
    }
    console.log(`OK   ${m.id}: ${m.crs}, ${m.verticalDatum} (${m.verticalDatumSource}), ${m.units}, ${m.tiles.length} tile(s), nodata ${(m.quality.nodataFraction * 100).toFixed(2)} %, layers hash verified; ${tileNote}`);
  }
  if (cat.rejected.length) process.exitCode = 1;
  if (cat.datasets.length === 0 && cat.rejected.length === 0) console.log('PENDING: no real terrain datasets in datasets/terrain. Real-data verification has not been done; run `npm run terrain:fetch` on a machine with internet access.');
}

async function main() {
  if (flag('verify')) return verify();
  const site = LIVE_SITES.find((s) => s.id === 'rub-al-khali')!;
  const centerLat = Number(arg('center-lat') ?? site.lat);
  const centerLon = Number(arg('center-lon') ?? site.lon);
  const box = windowAround(centerLat, centerLon);
  const id = arg('id') ?? 'copernicus-glo30-rub-al-khali';
  const wanted = tilesForWindow(box);
  console.log(`Window ${box.south.toFixed(4)}..${box.north.toFixed(4)} N, ${box.west.toFixed(4)}..${box.east.toFixed(4)} E (70 x 45 km, 28 x 18 cells of 2.5 km)`);
  console.log(`Tiles needed: ${wanted.map((t) => t.name).join(', ')}`);
  if (flag('plan')) { for (const t of wanted) console.log(`  ${BUCKET}/${t.name}/${t.name}.tif`); return; }

  const rasters: Raster[] = [];
  const metas: Array<TileMeta & { sha256: string; bytes: number; hashScope: 'tile-file' | 'window-raster' }> = [];
  const tileDir = arg('tile-dir');
  if (flag('ranged') && tileDir) throw new Error('--ranged and --tile-dir cannot be combined');
  let files: Array<{ name: string; file: string }> = [];
  if (flag('ranged')) {
    for (const t of wanted) {
      console.log(`reading window from ${t.name} by HTTP range requests ...`);
      const tile = await readTileFromTiff(await openRemoteTile(`${BUCKET}/${t.name}/${t.name}.tif`), t.name, box);
      rasters.push(tile.raster);
      const d = tile.raster.data as unknown as { buffer: ArrayBuffer; byteOffset: number; byteLength: number };
      const bytes = Buffer.from(d.buffer, d.byteOffset, d.byteLength);
      // Little-endian host assumed (all Windows, macOS and Linux x86/ARM targets). The hash covers the pixels read, NOT the whole tile.
      metas.push({ ...tile.meta, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength, hashScope: 'window-raster' });
      console.log(`read ${t.name}: window ${tile.raster.width}x${tile.raster.height} px (${(bytes.byteLength / 1024).toFixed(0)} kB), vertical CRS ${tile.meta.verticalCrs ?? 'not embedded'}`);
    }
  } else if (tileDir) {
    files = fs.readdirSync(tileDir).filter((f) => /\.tiff?$/i.test(f)).map((f) => ({ name: f.replace(/\.tiff?$/i, ''), file: path.join(tileDir, f) }));
    if (files.length === 0) throw new Error(`no .tif files in ${tileDir}`);
  } else {
    for (const t of wanted) { console.log(`downloading ${t.name} ...`); files.push({ name: t.name, file: await download(t.name) }); }
  }
  for (const f of files) {
    const buf = fs.readFileSync(f.file);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    let tile;
    try { tile = await readTile(ab, f.name, box); } catch (e) {
      if (tileDir && /does not overlap/.test(String(e))) { console.log(`skip ${f.name}: outside the window`); continue; }
      throw e;
    }
    rasters.push(tile.raster);
    metas.push({ ...tile.meta, sha256: fileSha(f.file), bytes: buf.byteLength, hashScope: 'tile-file' });
    console.log(`read ${f.name}: ${tile.meta.width}x${tile.meta.height} px, ${(tile.meta.xRes * 3600).toFixed(3)}" , vertical CRS ${tile.meta.verticalCrs ?? 'not embedded'}`);
  }
  const datumSources = new Set(metas.map((m) => m.verticalDatumSource));
  const summary = summariseWindow(rasters, box);
  if (summary.quality.nodataFraction > MAX_NODATA_FRACTION) throw new Error(`nodata fraction ${summary.quality.nodataFraction} exceeds ${MAX_NODATA_FRACTION}; refusing to write a dataset`);
  const L = summary.layers;
  console.log(`Window statistics: elevation ${Math.min(...L.elevM)}..${Math.max(...L.elevM)} m, mean slope P90 ${(L.slopeP90Deg.reduce((a, b) => a + b, 0) / L.slopeP90Deg.length).toFixed(1)} deg, max relief ${Math.max(...L.reliefM)} m, nodata ${(summary.quality.nodataFraction * 100).toFixed(3)} %`);

  const file = {
    manifest: {
      id,
      title: `Copernicus DEM GLO-30 relief, Rub' al Khali window (${centerLat.toFixed(2)} N, ${centerLon.toFixed(2)} E)`,
      kind: 'real',
      sourceKind: 'satellite',
      source: 'Copernicus DEM GLO-30 (TanDEM-X digital surface model, 30 m)',
      sourceUrl: 'https://registry.opendata.aws/copernicus-dem/',
      license: LICENSE,
      attribution: ATTRIBUTION,
      retrievedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      crs: 'EPSG:4326',
      verticalDatum: 'EGM2008',
      units: 'm',
      verticalDatumSource: datumSources.size === 1 && datumSources.has('embedded') ? 'embedded' : 'product-documentation',
      sourceResolutionM: 30,
      window: { centerLat, centerLon, west: box.west, south: box.south, east: box.east, north: box.north, cols: 28, rows: 18, cellKm: 2.5 },
      tiles: metas.map((m) => ({ name: m.name, sha256: m.sha256, hashScope: m.hashScope, bytes: m.bytes, bounds: m.bounds })),
      quality: summary.quality,
      layersSha256: sha256Hex(canonicalLayersJson(L)),
    },
    layers: L,
  };
  validateTerrainDataset(JSON.parse(JSON.stringify(file))); // the loader's own checks, before anything is written

  const xc = arg('cross-check-dir');
  if (xc) {
    const hgt: Raster[] = [];
    for (const f of fs.readdirSync(xc).filter((n) => /^[NS]\d{2}[EW]\d{3}\.hgt$/i.test(n))) {
      const m = /^([NS])(\d{2})([EW])(\d{3})/i.exec(f)!;
      const b = fs.readFileSync(path.join(xc, f));
      hgt.push(parseHgt(f, new Uint8Array(b.buffer, b.byteOffset, b.byteLength), (m[1].toUpperCase() === 'N' ? 1 : -1) * Number(m[2]), (m[3].toUpperCase() === 'E' ? 1 : -1) * Number(m[4])));
    }
    if (hgt.length) {
      const other = summariseWindow(hgt, box);
      const c = compareLayers(L.elevM, other.layers.elevM);
      console.log(`SRTM cross-check (report only; EGM96 vs EGM2008 not corrected): bias ${c.biasM} m, RMS ${c.rmsM} m, max |diff| ${c.maxAbsM} m over 504 cells`);
    } else console.log('cross-check: no SRTM .hgt files found');
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, `${id}.json`);
  fs.writeFileSync(out, JSON.stringify(file));
  console.log(`wrote ${out} (${fs.statSync(out).size} bytes). Run: npm run terrain:verify`);
}

main().catch((e) => { console.error(`terrain:fetch failed: ${e instanceof Error ? e.message : e}`); process.exit(1); });
