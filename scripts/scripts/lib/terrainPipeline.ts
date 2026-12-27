/**
 * Pure terrain pipeline: turns elevation rasters into the three per-cell layers. No file, network or
 * GeoTIFF code here, so it is unit-tested directly. It never invents a height: a cell the source tiles do
 * not cover, or that has no valid sample, is a hard error.
 *
 * Conventions: geographic coordinates (EPSG:4326, degrees), heights in metres. Pixel (i, j) is an area
 * pixel whose centre is (west + (i+.5)*xRes, north - (j+.5)*yRes).
 */
import { GRID_COLS, GRID_ROWS } from '../../shared/engine/pathfinder';
import { CELL_KM } from '../../shared/engine/terrainRelief';
import type { ReliefLayers } from '../../shared/engine/terrainRelief';
import { metresPerDegree } from '../../server/terrainDatasets';

export interface Raster {
  name: string;
  west: number;
  north: number;
  /** Pixel size in degrees (positive). */
  xRes: number;
  yRes: number;
  width: number;
  height: number;
  data: ArrayLike<number>;
  /** Value that means "no data" (also NaN and anything below -9000 m are treated as no data). */
  nodata: number | null;
}

export interface WindowBox {
  centerLat: number;
  centerLon: number;
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface WindowSummary {
  layers: ReliefLayers;
  quality: { nodataFraction: number; cellsWithNodata: number; minSamplesPerCell: number; samplesUsed: number };
  slopeSkipped: number;
  /** Names of the rasters that actually supplied samples. */
  usedRasters: string[];
}

/** The 70 x 45 km window centred on a point, in degrees (WGS84 metres-per-degree). */
export function windowAround(centerLat: number, centerLon: number): WindowBox {
  const mpd = metresPerDegree(centerLat);
  const halfLon = (GRID_COLS * CELL_KM * 1000) / mpd.lon / 2;
  const halfLat = (GRID_ROWS * CELL_KM * 1000) / mpd.lat / 2;
  return { centerLat, centerLon, west: centerLon - halfLon, east: centerLon + halfLon, south: centerLat - halfLat, north: centerLat + halfLat };
}

const isValid = (v: number, nodata: number | null) => Number.isFinite(v) && v > -9000 && (nodata === null || v !== nodata);

export function makeSampler(rasters: Raster[]) {
  /** NaN means outside every raster; -Infinity means inside a raster but no data. */
  const lookup = (lon: number, lat: number): { value: number; raster: Raster | null } => {
    for (const r of rasters) {
      const i = Math.floor((lon - r.west) / r.xRes);
      const j = Math.floor((r.north - lat) / r.yRes);
      if (i < 0 || j < 0 || i >= r.width || j >= r.height) continue;
      const v = r.data[j * r.width + i];
      return { value: isValid(v, r.nodata) ? v : Number.NEGATIVE_INFINITY, raster: r };
    }
    return { value: Number.NaN, raster: null };
  };
  return lookup;
}

/** Linear-interpolated percentile of an ascending array. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const k = (sorted.length - 1) * p;
  const lo = Math.floor(k);
  const hi = Math.ceil(k);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

/** Horn (1981) slope in degrees from a 3x3 neighbourhood (row-major, north-west first). */
export function hornSlopeDeg(z: number[], dxM: number, dyM: number): number {
  const dzdx = (z[2] + 2 * z[5] + z[8] - (z[0] + 2 * z[3] + z[6])) / (8 * dxM);
  const dzdy = (z[6] + 2 * z[7] + z[8] - (z[0] + 2 * z[1] + z[2])) / (8 * dyM);
  return (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

export function summariseWindow(rasters: Raster[], box: WindowBox): WindowSummary {
  if (rasters.length === 0) throw new Error('no source rasters were supplied');
  const look = makeSampler(rasters);
  const mpd = metresPerDegree(box.centerLat);
  const elevM: number[] = [];
  const slopeP90Deg: number[] = [];
  const reliefM: number[] = [];
  const used = new Set<string>();
  let samplesUsed = 0;
  let invalid = 0;
  let slopeSkipped = 0;
  let cellsWithNodata = 0;
  let minSamples = Number.POSITIVE_INFINITY;
  const cellW = (box.east - box.west) / GRID_COLS;
  const cellH = (box.north - box.south) / GRID_ROWS;
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      const w = box.west + c * cellW;
      const n = box.north - r * cellH;
      const centre = look(w + cellW / 2, n - cellH / 2);
      if (!centre.raster) throw new Error(`cell (${c},${r}) is not covered by any source tile: refusing to invent heights`);
      const { xRes, yRes } = centre.raster;
      const dx = xRes * mpd.lon;
      const dy = yRes * mpd.lat;
      const heights: number[] = [];
      const slopes: number[] = [];
      let bad = 0;
      for (let lat = n - yRes / 2; lat > n - cellH; lat -= yRes) {
        for (let lon = w + xRes / 2; lon < w + cellW; lon += xRes) {
          const s = look(lon, lat);
          if (!s.raster) throw new Error(`sample at ${lat.toFixed(5)}N ${lon.toFixed(5)}E is not covered by any source tile`);
          used.add(s.raster.name);
          if (s.value === Number.NEGATIVE_INFINITY) { bad++; continue; }
          heights.push(s.value);
          const nb: number[] = [];
          let ok = true;
          for (const dj of [1, 0, -1]) {
            for (const di of [-1, 0, 1]) {
              const v = look(lon + di * xRes, lat + dj * yRes).value;
              if (!Number.isFinite(v)) { ok = false; break; }
              nb.push(v);
            }
            if (!ok) break;
          }
          if (ok) slopes.push(hornSlopeDeg(nb, dx, dy));
          else slopeSkipped++;
        }
      }
      if (heights.length === 0) throw new Error(`cell (${c},${r}) has no valid elevation samples`);
      if (slopes.length === 0) throw new Error(`cell (${c},${r}) has no valid slope samples`);
      if (bad > 0) cellsWithNodata++;
      invalid += bad;
      samplesUsed += heights.length;
      minSamples = Math.min(minSamples, heights.length);
      heights.sort((a, b) => a - b);
      slopes.sort((a, b) => a - b);
      elevM.push(r1(heights.reduce((s, v) => s + v, 0) / heights.length));
      slopeP90Deg.push(r1(percentile(slopes, 0.9)));
      reliefM.push(r1(percentile(heights, 0.95) - percentile(heights, 0.05)));
    }
  }
  return {
    layers: { elevM, slopeP90Deg, reliefM },
    quality: {
      nodataFraction: Math.round((invalid / (invalid + samplesUsed)) * 1e6) / 1e6,
      cellsWithNodata,
      minSamplesPerCell: minSamples,
      samplesUsed,
    },
    slopeSkipped,
    usedRasters: [...used].sort(),
  };
}

/** Per-cell comparison of two elevation sources (e.g. Copernicus vs SRTM). Report-only: never used at runtime. */
export function compareLayers(a: number[], b: number[]): { biasM: number; rmsM: number; maxAbsM: number } {
  const d = a.map((v, i) => v - b[i]);
  const bias = d.reduce((s, v) => s + v, 0) / d.length;
  const rms = Math.sqrt(d.reduce((s, v) => s + v * v, 0) / d.length);
  return { biasM: r1(bias), rmsM: r1(rms), maxAbsM: r1(Math.max(...d.map(Math.abs))) };
}

/** Copernicus GLO-30 tile name for the 1-degree cell whose south-west corner is (lat, lon). */
export function copernicusTileName(lat: number, lon: number): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  const p = (v: number, n: number) => String(Math.abs(v)).padStart(n, '0');
  return `Copernicus_DSM_COG_10_${ns}${p(lat, 2)}_00_${ew}${p(lon, 3)}_00_DEM`;
}

export function tilesForWindow(box: WindowBox): Array<{ name: string; lat: number; lon: number }> {
  const out: Array<{ name: string; lat: number; lon: number }> = [];
  for (let lat = Math.floor(box.south); lat <= Math.floor(box.north); lat++) {
    for (let lon = Math.floor(box.west); lon <= Math.floor(box.east); lon++) out.push({ name: copernicusTileName(lat, lon), lat, lon });
  }
  return out;
}

/** SRTM .hgt (big-endian int16, 1 or 3 arc-second, voids -32768) as a Raster with area-pixel registration. */
export function parseHgt(name: string, buf: Uint8Array, lat0: number, lon0: number): Raster {
  const samples = Math.round(Math.sqrt(buf.byteLength / 2));
  if (samples * samples * 2 !== buf.byteLength || (samples !== 3601 && samples !== 1201)) throw new Error(`${name}: not a 1 or 3 arc-second .hgt file`);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const data = new Float32Array(samples * samples);
  for (let i = 0; i < data.length; i++) { const v = dv.getInt16(i * 2, false); data[i] = v === -32768 ? Number.NaN : v; }
  const res = 1 / (samples - 1);
  // Samples sit on the integer-degree lattice (point registration): shift half a pixel to express them as area pixels.
  return { name, west: lon0 - res / 2, north: lat0 + 1 + res / 2, xRes: res, yRes: res, width: samples, height: samples, data, nodata: null };
}
