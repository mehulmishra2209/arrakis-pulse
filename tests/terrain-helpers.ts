/**
 * Test-only builders for terrain datasets. `realShaped` produces an in-memory file that is shaped like a REAL
 * dataset (kind "real", satellite, tiles covering the window) so the real-dataset validation paths can be exercised.
 * Its heights are the synthetic fixture's formula: it is NOT real elevation and is never written to datasets/terrain.
 */
import { sha256Hex } from '../shared/engine/crypto';
import { canonicalLayersJson } from '../shared/engine/terrainRelief';
import type { TerrainDataset } from '../shared/engine/terrainRelief';
import { validateTerrainDataset } from '../server/terrainDatasets';
import { buildTerrainFixtureFile } from '../scripts/make-terrain-fixture';
import type { TerrainFixtureOptions } from '../scripts/make-terrain-fixture';
import { windowAround } from '../scripts/lib/terrainPipeline';

type Mut = (f: { manifest: Record<string, any>; layers: Record<string, number[]> }) => void;

export function realShapedFile(id = 'test-double-real-shaped', mutate?: Mut, o: TerrainFixtureOptions = {}) {
  const box = windowAround(21, 51);
  return buildTerrainFixtureFile({
    ...o,
    id,
    mutate: (f) => {
      const m = f.manifest as Record<string, any>;
      m.title = 'Test double shaped like a real terrain file (unit test only, NOT real elevation)';
      m.kind = 'real';
      m.sourceKind = 'satellite';
      m.source = 'Test double';
      m.sourceUrl = 'https://registry.opendata.aws/copernicus-dem/';
      m.license = 'Test double';
      m.attribution = 'Test double (unit test only)';
      m.verticalDatumSource = 'product-documentation';
      m.window = { centerLat: 21, centerLon: 51, west: box.west, south: box.south, east: box.east, north: box.north, cols: 28, rows: 18, cellKm: 2.5 };
      m.tiles = [
        { name: 'tile-nw', sha256: 'a'.repeat(64), bytes: 1000, bounds: [50, 21, 51, 22] },
        { name: 'tile-ne', sha256: 'b'.repeat(64), bytes: 1000, bounds: [51, 21, 52, 22] },
        { name: 'tile-sw', sha256: 'c'.repeat(64), bytes: 1000, bounds: [50, 20, 51, 21] },
        { name: 'tile-se', sha256: 'd'.repeat(64), bytes: 1000, bounds: [51, 20, 52, 21] },
      ];
      m.quality = { nodataFraction: 0.001, cellsWithNodata: 3, minSamplesPerCell: 6000, samplesUsed: 3_400_000 };
      mutate?.(f as never);
    },
  });
}

/** Re-hash after a mutation so only the intended defect is present. */
export const rehash = (f: { manifest: Record<string, any>; layers: any }) => { f.manifest.layersSha256 = sha256Hex(canonicalLayersJson(f.layers)); };

export const fixtureDs = (id?: string, o?: TerrainFixtureOptions): TerrainDataset => validateTerrainDataset(JSON.parse(JSON.stringify(buildTerrainFixtureFile({ ...o, ...(id ? { id } : {}) }))));
export const realDs = (id?: string, mutate?: Mut): TerrainDataset => validateTerrainDataset(JSON.parse(JSON.stringify(realShapedFile(id, mutate))));
