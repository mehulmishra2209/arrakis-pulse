/**
 * Real-terrain relief for the Pathfinding engine (hybrid mode). Pure: no I/O, clock, randomness or crypto.
 *
 * WHAT IS REAL AND WHAT IS NOT
 *   The three per-cell layers (mean elevation, local slope, relief) are aggregates of a real satellite
 *   surface model (Copernicus DEM GLO-30) computed offline and stored with the dataset. They are labelled
 *   DERIVED. Everything the simulation does with them (route costs, ascent along a route, which way a
 *   fictional crawler drives) is SIMULATED.
 *
 * WHAT RELIEF MAY AND MAY NOT DO
 *   It multiplies the movement cost (base cost and water cost) of an edge, never below 1.0, so the A*
 *   heuristic stays admissible. It never enters worm risk, the hold/abort thresholds, the fictional
 *   terrain classes, or the 'shortest' baseline policy.
 *
 * RESOLUTION
 *   The source is 30 m; the tactical grid is 28 x 18 cells of 2.5 km (CELL_KM). Each cell therefore
 *   summarises about 83 x 83 source pixels. Single dune faces are not resolved. The local-slope layer
 *   (P90 of per-pixel slope) keeps the roughness signal, while the grade between neighbouring cell
 *   means supplies the regional climb. Both are documented modelling choices, not vehicle physics.
 */
import type { Provenance } from './environment';

/** Kilometres per grid cell edge. The fictional map is 28 x 18 cells = 70 x 45 km. */
export const CELL_KM = 2.5;

export type TerrainMode = 'SIMULATED' | 'REAL_RELIEF';

export const RELIEF_WEIGHT_LIMITS = [0, 3] as const;
export const DEFAULT_RELIEF_WEIGHT = 1;
/** Slope (degrees) at which the slope term saturates. */
export const SLOPE_REF_DEG = 30;
/** Largest extra cost fraction contributed by local slope at weight 1 (factor 1.6). */
export const SLOPE_COST_MAX = 0.6;
/** Extra cost per unit of uphill grade (rise over run), and the cap on that extra, at weight 1. */
export const CLIMB_GAIN = 4;
export const CLIMB_CAP = 1;

export interface TerrainManifest {
  id: string;
  title: string;
  kind: 'real' | 'fixture';
  sourceKind: 'satellite' | 'fixture';
  source: string;
  sourceUrl: string;
  license: string;
  attribution: string;
  retrievedAt: string;
  crs: 'EPSG:4326';
  verticalDatum: 'EGM2008';
  /** Height unit of elevM and reliefM. */
  units: 'm';
  /** Whether the datum was read from the tile metadata or taken from the product documentation. */
  verticalDatumSource: 'embedded' | 'product-documentation' | 'fixture';
  sourceResolutionM: number;
  window: {
    /** null for a fixture: a synthetic surface has no place on Earth. */
    centerLat: number | null;
    centerLon: number | null;
    west: number | null;
    south: number | null;
    east: number | null;
    north: number | null;
    cols: number;
    rows: number;
    cellKm: number;
  };
  tiles: Array<{ name: string; sha256: string; bytes: number; bounds: [number, number, number, number] }>;
  quality: { nodataFraction: number; cellsWithNodata: number; minSamplesPerCell: number; samplesUsed: number };
  layersSha256: string;
}

export interface ReliefLayers {
  /** Mean surface height per cell, metres above the EGM2008 geoid. Row-major, north row first. */
  elevM: number[];
  /** 90th percentile of the per-pixel slope at source resolution, degrees. */
  slopeP90Deg: number[];
  /** 95th minus 5th percentile of heights inside the cell, metres. */
  reliefM: number[];
}

export interface TerrainDataset {
  manifest: TerrainManifest;
  layers: ReliefLayers;
}

export interface GeoField {
  path: string;
  provenance: Provenance;
  basis: string;
}

export interface GeoState {
  mode: 'REAL_RELIEF';
  dataset: TerrainManifest;
  /** Operator model parameter: how strongly relief raises routing cost (0 turns it off). A cost weight, not data. */
  reliefWeight: number;
  layers: ReliefLayers;
  /** SHA-256 of the canonical JSON of `layers`, re-checked on restore. */
  layersSha256: string;
  stats: { minElevM: number; maxElevM: number; meanSlopeP90Deg: number; maxSlopeP90Deg: number; maxReliefM: number };
  provenance: GeoField[];
  note: string;
  /**
   * Hazard isolation: while relief is active, sandworm, hazard and cellRisk come from a relief-blind reference world.
   * Counts are for operator commands the reference world took (mirrored) or could not take (skipped, always recorded).
   */
  reference?: { mirroredCommands: number; skippedCommands: number };
}

export interface ReliefField {
  elevM: ArrayLike<number>;
  slopeP90Deg: ArrayLike<number>;
  weight: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number, d: number) => {
  const m = 10 ** d;
  return Math.round(v * m) / m;
};

/** Canonical JSON used for the layer hash (fixed key order, independent of how a file was written). */
export function canonicalLayersJson(l: ReliefLayers): string {
  return JSON.stringify({ elevM: l.elevM, slopeP90Deg: l.slopeP90Deg, reliefM: l.reliefM });
}

/**
 * Movement-cost multiplier for stepping from cell `from` to cell `to` (row-major keys). Always >= 1.
 * Uphill grade uses the cell-mean heights; downhill gives no discount, which keeps the factor >= 1.
 */
export function reliefEdgeFactor(r: ReliefField, from: number, to: number, stepLen: number): number {
  const w = r.weight;
  if (!(w > 0)) return 1;
  const slope = clamp(r.slopeP90Deg[to] / SLOPE_REF_DEG, 0, 1);
  const grade = (r.elevM[to] - r.elevM[from]) / (stepLen * CELL_KM * 1000);
  const climb = Math.min(CLIMB_CAP, CLIMB_GAIN * Math.max(0, grade));
  return (1 + w * SLOPE_COST_MAX * slope) * (1 + w * climb);
}

export function reliefFieldOf(geo: GeoState | undefined): ReliefField | undefined {
  return geo ? { elevM: geo.layers.elevM, slopeP90Deg: geo.layers.slopeP90Deg, weight: geo.reliefWeight } : undefined;
}

/** Total climb and descent along a path of grid cells, in metres (cell-mean heights). */
export function pathAscent(elevM: ArrayLike<number>, path: Array<{ x: number; y: number }>, cols: number): { ascentM: number; descentM: number } {
  let up = 0;
  let down = 0;
  for (let i = 1; i < path.length; i++) {
    const dz = elevM[path[i].y * cols + path[i].x] - elevM[path[i - 1].y * cols + path[i - 1].x];
    if (dz > 0) up += dz;
    else down -= dz;
  }
  return { ascentM: round(up, 1), descentM: round(down, 1) };
}

export function computeGeo(ds: TerrainDataset, reliefWeight: number): GeoState {
  const { manifest, layers } = ds;
  const fixture = manifest.kind === 'fixture';
  const layerClass: Provenance = fixture ? 'SIMULATED' : 'DERIVED';
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const src = fixture ? 'SYNTHETIC TEST FIXTURE (not a real elevation model)' : `${manifest.source} (${manifest.sourceResolutionM} m surface model)`;
  return {
    mode: 'REAL_RELIEF',
    dataset: manifest,
    reliefWeight: round(clamp(reliefWeight, RELIEF_WEIGHT_LIMITS[0], RELIEF_WEIGHT_LIMITS[1]), 2),
    layers,
    layersSha256: manifest.layersSha256,
    stats: {
      minElevM: round(Math.min(...layers.elevM), 1),
      maxElevM: round(Math.max(...layers.elevM), 1),
      meanSlopeP90Deg: round(mean(layers.slopeP90Deg), 1),
      maxSlopeP90Deg: round(Math.max(...layers.slopeP90Deg), 1),
      maxReliefM: round(Math.max(...layers.reliefM), 1),
    },
    provenance: [
      { path: 'geo.layers.elevM', provenance: layerClass, basis: fixture ? `synthetic formula, ${src}` : `block mean of ${src} per ${manifest.window.cellKm} km cell, metres above the ${manifest.verticalDatum} geoid` },
      { path: 'geo.layers.slopeP90Deg', provenance: layerClass, basis: fixture ? `synthetic formula, ${src}` : `90th percentile of per-pixel Horn slope at ${manifest.sourceResolutionM} m inside the cell` },
      { path: 'geo.layers.reliefM', provenance: layerClass, basis: fixture ? `synthetic formula, ${src}` : '95th minus 5th percentile of heights inside the cell' },
      { path: 'fleet.routes (cost, water estimate, ascent)', provenance: 'SIMULATED', basis: 'fictional crawlers; cost model with documented assumptions; relief only multiplies movement and water cost' },
      { path: 'fleet.movement and dispatch decisions', provenance: 'SIMULATED', basis: 'simulated fleet; no real vehicle exists' },
      { path: 'terrain (fictional classes)', provenance: 'SIMULATED', basis: 'firm sand, dunes, drum sand, worm sign: never derived from real elevation' },
      { path: 'cellRisk and hold thresholds', provenance: 'SIMULATED', basis: 'sandworm field; relief never enters it' },
      { path: 'sandworm, hazard and sensor readings', provenance: 'SIMULATED', basis: 'computed in a relief-blind reference world while relief is active: sensors hear the reference world\'s vehicles and harvesters, not the relief-routed ones' },
    ],
    note: fixture
      ? 'SYNTHETIC TEST FIXTURE: invented relief for testing. Not real elevation.'
      : `Real relief from ${manifest.source}. Each ${manifest.window.cellKm} km cell summarises about ${Math.round((manifest.window.cellKm * 1000) / manifest.sourceResolutionM) ** 2} source pixels. Zone, site and unit names remain fictional.`,
  };
}
