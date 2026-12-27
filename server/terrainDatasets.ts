/**
 * Catalogue for hybrid terrain relief: loads, validates and hash-checks terrain dataset files.
 *
 * A file is { manifest, layers }. Nothing is trusted. The loader checks coordinate reference system, vertical
 * datum, units, geographic coverage, missing values, plausible ranges, per-layer integrity (SHA-256) and the
 * tile records. It never repairs a layer: missing heights reject the file, because inventing terrain would
 * misrepresent a fixture as an observation. Synthetic fixtures load only when explicitly allowed and always
 * carry kind "fixture".
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../shared/engine/crypto';
import { canonicalLayersJson } from '../shared/engine/terrainRelief';
import type { TerrainDataset } from '../shared/engine/terrainRelief';
import { GRID_COLS, GRID_ROWS } from '../shared/engine/pathfinder';

export const MAX_TERRAIN_FILE_BYTES = 400_000;
/** Largest fraction of source pixels inside the window that may be nodata; above it the script and loader refuse. */
export const MAX_NODATA_FRACTION = 0.05;
export const RANGES = {
  elevM: [-500, 9000],
  slopeP90Deg: [0, 90],
  reliefM: [0, 3000],
} as const;
const CELLS = GRID_COLS * GRID_ROWS;
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const lat = z.number().min(-90).max(90);
const lon = z.number().min(-180).max(180);

const fileSchema = z
  .object({
    manifest: z
      .object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/),
        title: z.string().min(3).max(200),
        kind: z.enum(['real', 'fixture']),
        sourceKind: z.enum(['satellite', 'fixture']),
        source: z.string().min(2).max(200),
        sourceUrl: z.string().url().max(300).refine((u) => u.startsWith('https://'), 'sourceUrl must be an https:// URL'),
        license: z.string().min(2).max(300),
        attribution: z.string().min(2).max(500),
        retrievedAt: z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'retrievedAt must be an ISO date'),
        crs: z.literal('EPSG:4326'),
        verticalDatum: z.literal('EGM2008'),
        units: z.literal('m'),
        verticalDatumSource: z.enum(['embedded', 'product-documentation', 'fixture']),
        sourceResolutionM: z.number().positive().max(1000),
        window: z
          .object({
            centerLat: lat.nullable(),
            centerLon: lon.nullable(),
            west: lon.nullable(),
            south: lat.nullable(),
            east: lon.nullable(),
            north: lat.nullable(),
            cols: z.literal(GRID_COLS),
            rows: z.literal(GRID_ROWS),
            cellKm: z.literal(2.5),
          })
          .strict(),
        tiles: z
          .array(
            z
              .object({
                name: z.string().min(3).max(120),
                sha256: hex64,
                /** What sha256 covers: the whole downloaded tile file (default) or only the window pixels read by HTTP range request. */
                hashScope: z.enum(['tile-file', 'window-raster']).optional(),
                bytes: z.number().int().positive(),
                bounds: z.tuple([lon, lat, lon, lat]),
              })
              .strict(),
          )
          .max(16),
        quality: z
          .object({
            nodataFraction: z.number().min(0).max(1),
            cellsWithNodata: z.number().int().min(0),
            minSamplesPerCell: z.number().int().min(0),
            samplesUsed: z.number().int().min(0),
          })
          .strict(),
        layersSha256: hex64,
      })
      .strict(),
    layers: z
      .object({
        elevM: z.array(z.number().finite()).length(CELLS),
        slopeP90Deg: z.array(z.number().finite()).length(CELLS),
        reliefM: z.array(z.number().finite()).length(CELLS),
      })
      .strict(),
  })
  .strict();

/** Metres per degree on the WGS84 ellipsoid at a latitude (series formulae). */
export function metresPerDegree(latDeg: number): { lat: number; lon: number } {
  const p = (latDeg * Math.PI) / 180;
  return {
    lat: 111132.92 - 559.82 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p),
    lon: 111412.84 * Math.cos(p) - 93.5 * Math.cos(3 * p) + 0.118 * Math.cos(5 * p),
  };
}

/** Throws a descriptive Error on any problem. */
export function validateTerrainDataset(raw: unknown): TerrainDataset {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`schema: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const { manifest: m, layers } = parsed.data;

  // Values: finite is enforced by the schema (no null/NaN), so a missing height can never be loaded.
  for (const k of ['elevM', 'slopeP90Deg', 'reliefM'] as const) {
    const [lo, hi] = RANGES[k];
    const bad = layers[k].findIndex((v) => v < lo || v > hi);
    if (bad >= 0) throw new Error(`${k}[${bad}] = ${layers[k][bad]} is outside the plausible range ${lo}..${hi}`);
  }

  // Integrity of the layers exactly as stored.
  const rawLayers = (raw as { layers: ReturnType<typeof JSON.parse> }).layers;
  if (sha256Hex(canonicalLayersJson(rawLayers)) !== m.layersSha256) throw new Error('layersSha256 mismatch: the layers differ from what the manifest hashed');

  if (m.kind === 'fixture') {
    if (m.sourceKind !== 'fixture' || !m.title.startsWith('SYNTHETIC TEST FIXTURE') || m.verticalDatumSource !== 'fixture') {
      throw new Error('a fixture must have sourceKind "fixture", verticalDatumSource "fixture" and a title starting "SYNTHETIC TEST FIXTURE"');
    }
    if (m.tiles.length > 0) throw new Error('a fixture must not list source tiles (it has none)');
    const w = m.window;
    if ([w.centerLat, w.centerLon, w.west, w.south, w.east, w.north].some((v) => v !== null)) throw new Error('a fixture must not claim a place on Earth (window coordinates must be null)');
    return { manifest: m, layers };
  }

  // ---- real dataset ----
  if (m.sourceKind !== 'satellite') throw new Error('a real dataset must have sourceKind "satellite"');
  if (m.verticalDatumSource === 'fixture') throw new Error('a real dataset cannot have verticalDatumSource "fixture"');
  if (m.title.startsWith('SYNTHETIC')) throw new Error('a real dataset cannot be titled as a synthetic fixture');
  const w = m.window;
  if ([w.centerLat, w.centerLon, w.west, w.south, w.east, w.north].some((v) => v === null)) throw new Error('a real dataset needs a complete geographic window');
  const [west, south, east, north, cLat, cLon] = [w.west!, w.south!, w.east!, w.north!, w.centerLat!, w.centerLon!];
  if (!(west < east && south < north)) throw new Error('window bounds are not ordered (west<east, south<north)');
  if (cLon < west || cLon > east || cLat < south || cLat > north) throw new Error('window centre lies outside its own bounds');
  // The window must have the physical size the grid claims (28 x 18 cells of 2.5 km), within 3 %.
  const mpd = metresPerDegree(cLat);
  const widthKm = ((east - west) * mpd.lon) / 1000;
  const heightKm = ((north - south) * mpd.lat) / 1000;
  const wantW = GRID_COLS * w.cellKm;
  const wantH = GRID_ROWS * w.cellKm;
  if (Math.abs(widthKm / wantW - 1) > 0.03 || Math.abs(heightKm / wantH - 1) > 0.03) {
    throw new Error(`window is ${widthKm.toFixed(1)} x ${heightKm.toFixed(1)} km but the grid is ${wantW} x ${wantH} km`);
  }
  // Coverage: every cell centre must fall inside at least one listed tile.
  if (m.tiles.length === 0) throw new Error('a real dataset must list the source tiles it was built from');
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const x = west + ((c + 0.5) / GRID_COLS) * (east - west);
      const y = north - ((r + 0.5) / GRID_ROWS) * (north - south);
      if (!m.tiles.some((t) => x >= t.bounds[0] && x <= t.bounds[2] && y >= t.bounds[1] && y <= t.bounds[3])) {
        throw new Error(`cell (${c},${r}) lies outside the source tiles: incomplete coverage`);
      }
    }
  }
  if (new Set(m.tiles.map((t) => t.name)).size !== m.tiles.length) throw new Error('duplicate tile names');
  if (m.quality.nodataFraction > MAX_NODATA_FRACTION) throw new Error(`nodata fraction ${m.quality.nodataFraction} exceeds the ${MAX_NODATA_FRACTION} limit`);
  if (m.quality.cellsWithNodata > 0 && m.quality.minSamplesPerCell === 0) throw new Error('a cell with no valid samples cannot be summarised');
  if (m.quality.samplesUsed <= 0) throw new Error('quality.samplesUsed must be positive');
  return { manifest: m, layers };
}

export interface TerrainCatalog {
  datasets: TerrainDataset[];
  rejected: Array<{ file: string; error: string }>;
}

export function loadTerrainCatalog(sources: Array<{ dir: string; fixtures: boolean }>): TerrainCatalog {
  const datasets: TerrainDataset[] = [];
  const rejected: TerrainCatalog['rejected'] = [];
  for (const { dir, fixtures } of sources) {
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        if (fs.statSync(full).size > MAX_TERRAIN_FILE_BYTES) throw new Error(`file larger than ${MAX_TERRAIN_FILE_BYTES} bytes`);
        const ds = validateTerrainDataset(JSON.parse(fs.readFileSync(full, 'utf8')));
        if ((ds.manifest.kind === 'fixture') !== fixtures) throw new Error(fixtures ? 'only fixtures belong in the fixture directory' : 'fixtures must not be placed in the terrain directory');
        if (datasets.some((d) => d.manifest.id === ds.manifest.id)) throw new Error(`duplicate dataset id "${ds.manifest.id}"`);
        datasets.push(ds);
      } catch (e) {
        rejected.push({ file: f, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return { datasets, rejected };
}
