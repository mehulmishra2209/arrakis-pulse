/** Terrain dataset loader: every way a file can be wrong must be refused, and a fixture can never pass as real. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTerrainCatalog, MAX_NODATA_FRACTION, MAX_TERRAIN_FILE_BYTES, RANGES, validateTerrainDataset } from '../server/terrainDatasets';
import { buildTerrainFixtureFile } from '../scripts/make-terrain-fixture';
import { realShapedFile, rehash } from './terrain-helpers';

const ok = (f: unknown) => validateTerrainDataset(JSON.parse(JSON.stringify(f)));
const bad = (f: unknown, rx: RegExp) => expect(() => ok(f)).toThrow(rx);

describe('terrain loader: accepts valid files', () => {
  it('accepts the synthetic fixture and labels it a fixture', () => {
    const ds = ok(buildTerrainFixtureFile());
    expect(ds.manifest.kind).toBe('fixture');
    expect(ds.manifest.sourceKind).toBe('fixture');
    expect(ds.manifest.title).toMatch(/^SYNTHETIC TEST FIXTURE/);
    expect(ds.manifest.window.centerLat).toBeNull();
    expect(ds.manifest.tiles).toEqual([]);
    expect(ds.layers.elevM).toHaveLength(504);
  });
  it('accepts a file shaped like a real dataset', () => {
    const ds = ok(realShapedFile());
    expect(ds.manifest).toMatchObject({ kind: 'real', sourceKind: 'satellite', crs: 'EPSG:4326', verticalDatum: 'EGM2008', units: 'm' });
    expect(ds.manifest.tiles).toHaveLength(4);
  });
  it('the shipped fixture file on disk is valid and byte-for-byte what the generator makes', () => {
    const onDisk = fs.readFileSync('tests/fixtures/terrain/synthetic-fixture-ridge.json', 'utf8');
    expect(onDisk).toBe(JSON.stringify(buildTerrainFixtureFile()));
    expect(ok(JSON.parse(onDisk)).manifest.id).toBe('synthetic-fixture-ridge');
  });
});

describe('terrain loader: coordinate system, datum and units', () => {
  it('rejects a wrong horizontal CRS', () => bad(realShapedFile(undefined, (f) => { f.manifest.crs = 'EPSG:3857'; }), /crs/));
  it('rejects a wrong vertical datum (EGM96 is not EGM2008)', () => bad(realShapedFile(undefined, (f) => { f.manifest.verticalDatum = 'EGM96'; }), /verticalDatum/));
  it('rejects non-metre units', () => bad(realShapedFile(undefined, (f) => { f.manifest.units = 'ft'; }), /units/));
  it('rejects an unknown vertical-datum source', () => bad(realShapedFile(undefined, (f) => { f.manifest.verticalDatumSource = 'guess'; }), /verticalDatumSource/));
  it('rejects a grid that is not 28 x 18 cells of 2.5 km', () => {
    bad(realShapedFile(undefined, (f) => { f.manifest.window.cols = 30; }), /cols/);
    bad(realShapedFile(undefined, (f) => { f.manifest.window.cellKm = 1; }), /cellKm/);
  });
});

describe('terrain loader: missing values and ranges', () => {
  it('rejects a null (missing) height instead of filling it', () => bad(realShapedFile(undefined, (f) => { (f.layers.elevM as any)[10] = null; }, {}), /elevM/));
  it('rejects NaN and Infinity (they become null in JSON)', () => {
    bad(realShapedFile(undefined, (f) => { (f.layers.slopeP90Deg as any)[0] = Number.NaN; }), /slopeP90Deg/);
    bad(realShapedFile(undefined, (f) => { (f.layers.reliefM as any)[0] = Number.POSITIVE_INFINITY; }), /reliefM/);
  });
  it('rejects a layer of the wrong length', () => bad(realShapedFile(undefined, (f) => { f.layers.elevM.pop(); }), /elevM/));
  it('rejects an extra or unknown layer', () => bad(realShapedFile(undefined, (f) => { (f.layers as any).aspect = f.layers.elevM; }), /schema/));
  for (const [layer, [lo, hi]] of Object.entries(RANGES)) {
    it(`rejects ${layer} outside ${lo}..${hi}`, () => {
      bad(realShapedFile(undefined, (f) => { f.layers[layer][5] = hi + 1; rehash(f); }), new RegExp(`${layer}\\[5\\]`));
      bad(realShapedFile(undefined, (f) => { f.layers[layer][5] = lo - 1; rehash(f); }), new RegExp(`${layer}\\[5\\]`));
    });
  }
  it('accepts exactly the range limits', () => {
    expect(() => ok(realShapedFile(undefined, (f) => { f.layers.elevM[0] = -500; f.layers.elevM[1] = 9000; f.layers.slopeP90Deg[0] = 0; f.layers.slopeP90Deg[1] = 90; f.layers.reliefM[0] = 0; f.layers.reliefM[1] = 3000; rehash(f); }))).not.toThrow();
  });
});

describe('terrain loader: integrity', () => {
  it('rejects layers that differ from the hash the manifest recorded', () => {
    const f: any = realShapedFile();
    f.layers.elevM[3] += 1;
    bad(f, /layersSha256 mismatch/);
  });
  it('a one-digit change in any single layer is caught', () => {
    for (const k of ['elevM', 'slopeP90Deg', 'reliefM']) {
      const f: any = realShapedFile();
      f.layers[k][100] = Math.round((f.layers[k][100] + 0.1) * 10) / 10;
      bad(f, /layersSha256 mismatch/);
    }
  });
  it('rejects an unknown top-level or manifest field (strict)', () => {
    const f: any = realShapedFile(); f.manifest.note = 'x'; bad(f, /schema/);
    const g: any = realShapedFile(); g.extra = 1; bad(g, /schema/);
  });
  it('rejects a non-https source URL', () => bad(realShapedFile(undefined, (f) => { f.manifest.sourceUrl = 'http://example.com'; }), /https/));
  it('rejects a bad id and a bad date', () => {
    bad(realShapedFile('Bad Id'), /id/);
    bad(realShapedFile(undefined, (f) => { f.manifest.retrievedAt = 'yesterday'; }), /retrievedAt/);
  });
  it('rejects a tile record with a malformed hash', () => bad(realShapedFile(undefined, (f) => { f.manifest.tiles[0].sha256 = 'abc'; }), /sha256/));
});

describe('terrain loader: geographic coverage and size', () => {
  it('rejects a real dataset with no tiles', () => bad(realShapedFile(undefined, (f) => { f.manifest.tiles = []; }), /must list the source tiles/));
  it('rejects incomplete tile coverage (a cell outside every tile)', () => bad(realShapedFile(undefined, (f) => { f.manifest.tiles = f.manifest.tiles.slice(0, 3); }), /incomplete coverage/));
  it('rejects a window of the wrong physical size', () => bad(realShapedFile(undefined, (f) => { f.manifest.window.east += 0.1; }), /km but the grid is/));
  it('rejects unordered bounds and a centre outside the window', () => {
    bad(realShapedFile(undefined, (f) => { [f.manifest.window.west, f.manifest.window.east] = [f.manifest.window.east, f.manifest.window.west]; }), /not ordered/);
    bad(realShapedFile(undefined, (f) => { f.manifest.window.centerLat = 30; }), /centre lies outside/);
  });
  it('rejects a real dataset with missing window coordinates', () => bad(realShapedFile(undefined, (f) => { f.manifest.window.west = null; }), /complete geographic window/));
  it('rejects duplicate tile names', () => bad(realShapedFile(undefined, (f) => { f.manifest.tiles[1].name = f.manifest.tiles[0].name; }), /duplicate tile names/));
  it('the nodata limit is the documented 5 %, pinned by literal values (not relative to the constant)', () => {
    expect(MAX_NODATA_FRACTION).toBe(0.05);
    bad(realShapedFile(undefined, (f) => { f.manifest.quality.nodataFraction = 0.06; }), /nodata fraction/);
    bad(realShapedFile(undefined, (f) => { f.manifest.quality.nodataFraction = 0.25; }), /nodata fraction/);
    expect(() => ok(realShapedFile(undefined, (f) => { f.manifest.quality.nodataFraction = 0.05; }))).not.toThrow();
    expect(() => ok(realShapedFile(undefined, (f) => { f.manifest.quality.nodataFraction = 0.04; }))).not.toThrow();
  });
  it('rejects nodata above the limit and accepts exactly the limit', () => {
    bad(realShapedFile(undefined, (f) => { f.manifest.quality.nodataFraction = MAX_NODATA_FRACTION + 0.001; }), /nodata fraction/);
    expect(() => ok(realShapedFile(undefined, (f) => { f.manifest.quality.nodataFraction = MAX_NODATA_FRACTION; }))).not.toThrow();
  });
  it('rejects a cell with no valid samples and a run that used no samples', () => {
    bad(realShapedFile(undefined, (f) => { f.manifest.quality.minSamplesPerCell = 0; }), /no valid samples/);
    bad(realShapedFile(undefined, (f) => { f.manifest.quality.samplesUsed = 0; }), /samplesUsed/);
  });
});

describe('terrain loader: a fixture can never pass as real, nor real as a fixture', () => {
  it('a fixture must be titled SYNTHETIC TEST FIXTURE', () => bad(buildTerrainFixtureFile({ mutate: (f) => { (f.manifest as any).title = 'Copernicus DEM relief'; } }), /fixture must have/));
  it('a fixture must have sourceKind fixture', () => bad(buildTerrainFixtureFile({ mutate: (f) => { (f.manifest as any).sourceKind = 'satellite'; } }), /fixture must have/));
  it('a fixture must not claim a place on Earth', () => bad(buildTerrainFixtureFile({ mutate: (f) => { (f.manifest as any).window.centerLat = 21; } }), /place on Earth/));
  it('a fixture must not list tiles', () => bad(buildTerrainFixtureFile({ mutate: (f) => { (f.manifest as any).tiles = [{ name: 'tile', sha256: 'a'.repeat(64), bytes: 1, bounds: [0, 0, 1, 1] }]; } }), /must not list source tiles/));
  it('a real dataset cannot carry sourceKind fixture, a fixture datum source or a synthetic title', () => {
    bad(realShapedFile(undefined, (f) => { f.manifest.sourceKind = 'fixture'; }), /sourceKind/);
    bad(realShapedFile(undefined, (f) => { f.manifest.verticalDatumSource = 'fixture'; }), /verticalDatumSource/);
    bad(realShapedFile(undefined, (f) => { f.manifest.title = 'SYNTHETIC TEST FIXTURE: pretending'; }), /synthetic fixture/);
  });
});

describe('terrain catalog', () => {
  const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'terrain-cat-'));
  const write = (dir: string, name: string, v: unknown) => fs.writeFileSync(path.join(dir, name), typeof v === 'string' ? v : JSON.stringify(v));
  it('loads fixtures only from the fixture directory and real files only from the real directory', () => {
    const real = mk(); const fx = mk();
    write(real, 'fixture-in-real.json', buildTerrainFixtureFile({ id: 'fixture-in-real' }));
    write(fx, 'real-in-fixtures.json', realShapedFile('real-in-fixtures'));
    write(fx, 'ok-fixture.json', buildTerrainFixtureFile({ id: 'ok-fixture' }));
    write(real, 'ok-real.json', realShapedFile('ok-real'));
    const c = loadTerrainCatalog([{ dir: real, fixtures: false }, { dir: fx, fixtures: true }]);
    expect(c.datasets.map((d) => d.manifest.id).sort()).toEqual(['ok-fixture', 'ok-real']);
    expect(c.rejected.find((r) => r.file === 'fixture-in-real.json')?.error).toMatch(/fixtures must not be placed/);
    expect(c.rejected.find((r) => r.file === 'real-in-fixtures.json')?.error).toMatch(/only fixtures belong/);
  });
  it('rejects duplicate ids, oversize files and malformed JSON, and keeps the good ones', () => {
    const d = mk();
    write(d, 'a.json', realShapedFile('same-id')); write(d, 'b.json', realShapedFile('same-id'));
    write(d, 'big.json', ' '.repeat(MAX_TERRAIN_FILE_BYTES + 1)); write(d, 'broken.json', '{nope');
    const c = loadTerrainCatalog([{ dir: d, fixtures: false }]);
    expect(c.datasets).toHaveLength(1);
    expect(c.rejected.map((r) => r.file).sort()).toEqual(['b.json', 'big.json', 'broken.json']);
    expect(c.rejected.find((r) => r.file === 'b.json')?.error).toMatch(/duplicate dataset id/);
    expect(c.rejected.find((r) => r.file === 'big.json')?.error).toMatch(/larger than/);
  });
  it('a missing directory is not an error (nothing loaded, nothing rejected)', () => {
    expect(loadTerrainCatalog([{ dir: '/no/such/dir', fixtures: false }])).toEqual({ datasets: [], rejected: [] });
  });
  it('the real fixture loads from tests/fixtures/terrain and never from a real directory', () => {
    const asFixture = loadTerrainCatalog([{ dir: 'tests/fixtures/terrain', fixtures: true }]);
    expect(asFixture.datasets.map((d) => d.manifest.id)).toEqual(['synthetic-fixture-ridge']);
    const asReal = loadTerrainCatalog([{ dir: 'tests/fixtures/terrain', fixtures: false }]);
    expect(asReal.datasets).toEqual([]);
    expect(asReal.rejected[0].error).toMatch(/fixtures must not be placed/);
  });
});
