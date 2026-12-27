/**
 * Offline terrain pipeline tests. Every raster here is SYNTHETIC (an analytic plane or ramp written as an
 * in-memory GeoTIFF). They exercise the maths and the validation; they say nothing about real elevation.
 */
import { describe, expect, it } from 'vitest';
import { writeArrayBuffer } from 'geotiff';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTile } from '../scripts/lib/geotiffTiles';
import { compareLayers, copernicusTileName, hornSlopeDeg, parseHgt, percentile, summariseWindow, tilesForWindow, windowAround } from '../scripts/lib/terrainPipeline';
import type { Raster } from '../scripts/lib/terrainPipeline';
import { MAX_NODATA_FRACTION, metresPerDegree, validateTerrainDataset } from '../server/terrainDatasets';

const LAT = 21.0;
const LON = 51.0;
const RES = 0.0008333333; // ~3 arc-seconds: coarse enough for a fast test
const box = windowAround(LAT, LON);

interface TileSpec { west: number; north: number; size: number; z: (lon: number, lat: number) => number; keys?: Record<string, number>; nodata?: number | null; holes?: Array<[number, number]> }

/** A synthetic GeoTIFF tile covering [west, west+size*RES] x [north-size*RES, north]. */
function tileBuffer(t: TileSpec): ArrayBuffer {
  const data = new Float32Array(t.size * t.size);
  for (let j = 0; j < t.size; j++) for (let i = 0; i < t.size; i++) data[j * t.size + i] = t.z(t.west + (i + 0.5) * RES, t.north - (j + 0.5) * RES);
  for (const [i, j] of t.holes ?? []) data[j * t.size + i] = t.nodata ?? -32767;
  const meta: Record<string, unknown> = {
    height: t.size, width: t.size,
    ModelPixelScale: [RES, RES, 0], ModelTiepoint: [0, 0, 0, t.west, t.north, 0],
    GTModelTypeGeoKey: 2, GTRasterTypeGeoKey: 1, GeographicTypeGeoKey: 4326, VerticalCSTypeGeoKey: 3855, VerticalUnitsGeoKey: 9001,
    SamplesPerPixel: 1, BitsPerSample: [32], SampleFormat: [3], PhotometricInterpretation: 1,
    ...(t.nodata === null ? {} : { GDAL_NODATA: String(t.nodata ?? -32767) }),
    ...(t.keys ?? {}),
  };
  return writeArrayBuffer(data, meta as never) as ArrayBuffer;
}

const mpd = metresPerDegree(LAT);
/** Plane rising east at 0.5 % and north at 0.2 % (heights stay inside the loader's plausible range): slope = atan(hypot(.005,.002)). */
const GX = 0.005;
const GY = 0.002;
const plane = (lon: number, lat: number) => 300 + GX * (lon - LON) * mpd.lon + GY * (lat - LAT) * mpd.lat;
const PLANE_SLOPE_DEG = (Math.atan(Math.hypot(GX, GY)) * 180) / Math.PI;
// Four tiles that together cover the window (they meet at the window centre).
const SIZE = 480;
const quad = (over: Partial<TileSpec> = {}): TileSpec[] => [
  { west: LON - SIZE * RES, north: LAT + SIZE * RES, size: SIZE, z: plane, ...over },
  { west: LON, north: LAT + SIZE * RES, size: SIZE, z: plane, ...over },
  { west: LON - SIZE * RES, north: LAT, size: SIZE, z: plane, ...over },
  { west: LON, north: LAT, size: SIZE, z: plane, ...over },
];
async function rasters(specs: TileSpec[]): Promise<Raster[]> {
  const out: Raster[] = [];
  for (let i = 0; i < specs.length; i++) out.push((await readTile(tileBuffer(specs[i]), `synthetic-tile-${i}`, box)).raster);
  return out;
}

describe('window geometry', () => {
  it('is 70 x 45 km, centred, and straddles four 1-degree tiles at 21 N 51 E', () => {
    const km = (((box.east - box.west) * mpd.lon) / 1000);
    expect(km).toBeCloseTo(70, 1);
    expect(((box.north - box.south) * mpd.lat) / 1000).toBeCloseTo(45, 1);
    expect(tilesForWindow(box).map((t) => t.name)).toEqual([
      'Copernicus_DSM_COG_10_N20_00_E050_00_DEM', 'Copernicus_DSM_COG_10_N20_00_E051_00_DEM',
      'Copernicus_DSM_COG_10_N21_00_E050_00_DEM', 'Copernicus_DSM_COG_10_N21_00_E051_00_DEM',
    ]);
  });
  it('names tiles in every hemisphere', () => {
    expect(copernicusTileName(-3, -61)).toBe('Copernicus_DSM_COG_10_S03_00_W061_00_DEM');
  });
});

describe('maths', () => {
  it('Horn slope recovers an analytic gradient', () => {
    // z = 0.1 * x (east-facing 10 % grade), 30 m pixels
    const z = [-3, 0, 3, -3, 0, 3, -3, 0, 3];
    expect(hornSlopeDeg(z, 30, 30)).toBeCloseTo((Math.atan(0.1) * 180) / Math.PI, 6);
    expect(hornSlopeDeg([5, 5, 5, 5, 5, 5, 5, 5, 5], 30, 30)).toBe(0);
  });
  it('interpolates percentiles', () => {
    expect(percentile([0, 10], 0.5)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5], 0.9)).toBeCloseTo(4.6, 9);
  });
  it('compares two layers (bias, RMS, max)', () => {
    expect(compareLayers([10, 12], [9, 9])).toEqual({ biasM: 2, rmsM: 2.2, maxAbsM: 3 });
  });
});

describe('GeoTIFF adapter validation', () => {
  it('reads CRS, vertical CRS, resolution and nodata', async () => {
    const r = await readTile(tileBuffer(quad()[0]), 't', box);
    expect(r.meta.geographicCrs).toBe(4326);
    expect(r.meta.verticalCrs).toBe(3855);
    expect(r.meta.verticalDatumSource).toBe('embedded');
    expect(r.meta.nodata).toBe(-32767);
    expect(r.meta.xRes).toBeCloseTo(RES, 9);
  });
  it('rejects a wrong horizontal CRS', async () => {
    await expect(readTile(tileBuffer({ ...quad()[0], keys: { GeographicTypeGeoKey: 4269 } }), 't', box)).rejects.toThrow(/expected EPSG:4326/);
  });
  it('rejects a wrong vertical datum', async () => {
    await expect(readTile(tileBuffer({ ...quad()[0], keys: { VerticalCSTypeGeoKey: 5703 } }), 't', box)).rejects.toThrow(/not EGM2008/);
  });
  it('rejects non-metre vertical units', async () => {
    await expect(readTile(tileBuffer({ ...quad()[0], keys: { VerticalUnitsGeoKey: 9002 } }), 't', box)).rejects.toThrow(/not metres/);
  });
  it('records that the datum came from product documentation when the tile does not embed one', async () => {
    const buf = tileBuffer({ ...quad()[0], keys: { VerticalCSTypeGeoKey: 32767 } });
    expect((await readTile(buf, 't', box)).meta.verticalDatumSource).toBe('product-documentation');
  });
});

describe('window summary', () => {
  it('recovers the analytic plane: mean height, slope and relief per cell', async () => {
    const s = summariseWindow(await rasters(quad()), box);
    expect(s.layers.elevM).toHaveLength(504);
    // Cell (0,0) mean height = plane at the cell centre (a plane's block mean equals its centre value).
    const cw = (box.east - box.west) / 28;
    const ch = (box.north - box.south) / 18;
    const c = (col: number, row: number) => plane(box.west + (col + 0.5) * cw, box.north - (row + 0.5) * ch);
    for (const [col, row] of [[0, 0], [13, 8], [27, 17]] as const) expect(Math.abs(s.layers.elevM[row * 28 + col] - c(col, row))).toBeLessThan(0.6);
    expect(Math.max(...s.layers.slopeP90Deg.map((v) => Math.abs(v - PLANE_SLOPE_DEG)))).toBeLessThan(0.1);
    // Relief (P95 - P5) of a plane stays below its full range across the cell and above half of it.
    const range = (GX + GY) * 2500;
    expect(s.layers.reliefM[0]).toBeGreaterThan(range * 0.5);
    expect(s.layers.reliefM[0]).toBeLessThan(range);
    expect(s.quality.nodataFraction).toBe(0);
    expect(s.usedRasters).toHaveLength(4);
  });
  it('counts nodata but does not let it leak into the statistics', async () => {
    const holes: Array<[number, number]> = [];
    for (let i = 200; i < 230; i++) holes.push([i, 240]);
    const clean = summariseWindow(await rasters(quad()), box);
    const holey = summariseWindow(await rasters(quad({ holes })), box);
    expect(holey.quality.nodataFraction).toBeGreaterThan(0);
    expect(holey.quality.cellsWithNodata).toBeGreaterThan(0);
    expect(holey.quality.nodataFraction).toBeLessThan(MAX_NODATA_FRACTION);
    // Dropping samples shifts only the cells that contain a hole pixel, and by less than the in-cell height range.
    const cw = (box.east - box.west) / 28;
    const ch = (box.north - box.south) / 18;
    const hit = new Set(holes.map(([i, j]) => {
      const lon = LON - SIZE * RES + (i + 0.5) * RES;
      const lat = LAT + SIZE * RES - (j + 0.5) * RES;
      return Math.floor((box.north - lat) / ch) * 28 + Math.floor((lon - box.west) / cw);
    }));
    const diffs = holey.layers.elevM.map((v, i) => Math.abs(v - clean.layers.elevM[i]));
    // A hole pixel on a cell boundary can be sampled by the neighbouring cell (nearest-pixel sampling, grids not aligned): allow one rounding unit (0.1 m) there.
    diffs.forEach((d, i) => { if (!hit.has(i)) expect(d).toBeLessThanOrEqual(0.1 + 1e-9); });
    expect(diffs.some((d) => d > 0)).toBe(true);
    expect(Math.max(...diffs)).toBeLessThan(((GX + GY) * 2500) / 2);
    expect(holey.layers.elevM.every((v) => v > 0)).toBe(true); // a -32767 sentinel never reaches the output
  });
  it('honours a plausible-looking nodata value (5 m) via the declared nodata, not just a sentinel range', async () => {
    const holes: Array<[number, number]> = [];
    for (let i = 200; i < 230; i++) holes.push([i, 240]);
    const specs = quad({ holes, nodata: 5 });
    const r = await rasters(specs);
    expect(r[0].nodata).toBe(5);
    const s5 = summariseWindow(r, box);
    expect(s5.quality.nodataFraction).toBeGreaterThan(0);
    // The same file with the nodata declaration ignored would average the 5 m holes in: it must differ.
    const ignored = summariseWindow(r.map((x) => ({ ...x, nodata: null })), box);
    expect(ignored.quality.nodataFraction).toBe(0);
    expect(Math.max(...s5.layers.elevM.map((v, i) => Math.abs(v - ignored.layers.elevM[i])))).toBeGreaterThan(0.05);
  });
  it('fails hard when a tile is missing from the window (never invents heights)', async () => {
    const three = (await rasters(quad())).slice(0, 3);
    expect(() => summariseWindow(three, box)).toThrow(/not covered by any source tile/);
  });
  it('fails when a cell has no valid samples at all', async () => {
    const holes: Array<[number, number]> = [];
    for (let j = 0; j < SIZE; j++) for (let i = 0; i < SIZE; i++) holes.push([i, j]);
    await expect(async () => summariseWindow(await rasters(quad({ holes })), box)).rejects.toThrow(/no valid elevation samples/);
  });
  it('is deterministic', async () => {
    const r = await rasters(quad());
    expect(JSON.stringify(summariseWindow(r, box).layers)).toBe(JSON.stringify(summariseWindow(r, box).layers));
  });
});

describe('SRTM .hgt parser', () => {
  it('parses a big-endian tile and treats -32768 as a void', () => {
    const n = 1201;
    const buf = new Uint8Array(n * n * 2);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < n * n; i++) dv.setInt16(i * 2, 400, false);
    dv.setInt16(10, -32768, false);
    const r = parseHgt('N21E051.hgt', buf, 21, 51);
    expect(r.width).toBe(1201);
    expect(r.data[0]).toBe(400);
    expect(Number.isNaN(r.data[5])).toBe(true);
    expect(() => parseHgt('x', new Uint8Array(100), 0, 0)).toThrow(/not a 1 or 3 arc-second/);
  });
});

describe('fetch-terrain CLI with local tiles (synthetic)', () => {
  it('builds a dataset the loader accepts, and refuses incomplete coverage', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terrain-cli-'));
    const tiles = path.join(dir, 'tiles');
    fs.mkdirSync(tiles);
    quad().forEach((t, i) => fs.writeFileSync(path.join(tiles, `synthetic-tile-${i}.tif`), Buffer.from(tileBuffer(t))));
    const tsx = path.resolve('node_modules/.bin/tsx');
    const script = path.resolve('scripts/fetch-terrain.ts');
    const run = (args: string[]) => spawnSync(tsx, [script, ...args], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
    const ok = run(['--tile-dir', tiles, '--id', 'synthetic-cli-check']);
    expect(ok.status, ok.stderr + ok.stdout).toBe(0);
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'datasets/terrain/synthetic-cli-check.json'), 'utf8'));
    const ds = validateTerrainDataset(file);
    expect(ds.manifest.tiles).toHaveLength(4);
    expect(ds.manifest.verticalDatumSource).toBe('embedded');
    expect(ds.manifest.tiles.every((t) => /^[0-9a-f]{64}$/.test(t.sha256))).toBe(true);
    expect(JSON.stringify(file).length).toBeLessThan(400_000);
    // terrain:verify accepts it (offline)
    const v = run(['--verify']);
    expect(v.stdout).toMatch(/OK\s+synthetic-cli-check/);
    // Remove one tile: the CLI must fail rather than invent heights.
    fs.rmSync(path.join(tiles, 'synthetic-tile-3.tif'));
    const bad = run(['--tile-dir', tiles, '--id', 'synthetic-cli-missing']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/not covered by any source tile/);
    expect(fs.existsSync(path.join(dir, 'datasets/terrain/synthetic-cli-missing.json'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 180_000);
});
